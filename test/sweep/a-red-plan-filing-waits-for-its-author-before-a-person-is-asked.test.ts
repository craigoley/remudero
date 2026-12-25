import assert from "node:assert/strict";
import { test } from "node:test";

import type { ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, HELD_ESCALATION_SLO_MS, runSweep, type OpenPrView, type PlanRepairFacts, type SweepDeps } from "#src/lib/sweep.js";

// A session files a plan pull request, its gate goes red, and the session pushes the correction minutes later. The sweep
// has no remedy for a plan filing the fleet does not own, so it opened a needs-human issue between the two pushes and
// the push then closed it: a person was asked about work somebody was already doing.

const PR = 700, MINUTE = 60_000, START = Date.parse("2026-12-25T12:00:00Z");
const HEAD = "a".repeat(40), PUSHED = "b".repeat(40);

function filing(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: PR, prUrl: `https://github.com/o/r/pull/${PR}`, taskId: undefined, headSha: HEAD, headRefName: "claude/a-session",
    isPlanFiling: true, autoMergeArmed: false, priorStrikes: 0, lastActivityAt: new Date(START).toISOString(), checksState: "red",
    reviewState: "pending", unmetCriteria: [], body: "A plan filing.\n",
    ciFailures: [{ name: "ops-gate", logTail: "refused", statusDescription: "refused" }], ...over } as OpenPrView;
}

/** Twenty earlier pull requests held by `blocker` for `minutes` each, as rotation keeps them: enough for a class's own deadline. */
function cleared(blocker: string, minutes: number, firstPr: number): Record<string, unknown>[] {
  return Array.from({ length: 20 }, (_, i) => {
    const since = START - (48 * 60 - i) * MINUTE;
    return { ts: new Date(since + minutes * MINUTE).toISOString(), step: "sweep.blocker_cleared", pr_number: firstPr + i, blocker,
      blocker_since: new Date(since).toISOString(), cleared_at: new Date(since + minutes * MINUTE).toISOString() };
  });
}

function fixture(history: Record<string, unknown>[], facts: NonNullable<SweepDeps["readPlanRepairFacts"]>) {
  const rows = [...history], asked: string[] = [], logged: string[] = [];
  let now = START, reads = 0;
  const host: ParkedPrHost = {
    planFilingTarget: { owner: "o", repo: "r", checkoutDir: "/unused" },
    readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }),
    reserveTaskId: () => "W1-T900700",
    landTaskFiles: async () => ({ prUrl: "https://github.com/o/r/pull/99" }),
    closePr: async () => {},
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/plan-author", runId: "plan-author", now: () => now, readLedger: () => rows,
    appendLine: (_path, row) => { rows.push({ ts: new Date(now).toISOString(), ...row }); },
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: (_pr, reason) => { asked.push(reason); },
    log: (step: string) => { logged.push(step); },
    parkedPr: host, repairPlanPr: () => ({ outcome: "unwired" }), readPlanRepairFacts: (pr, handoffJobId) => { reads++; return facts(pr, handoffJobId); },
  } as SweepDeps;
  return { rows, asked, logged, reads: () => reads,
    async at(minutes: number, pr: OpenPrView = filing()) { now = START + minutes * MINUTE; await runSweep([pr], deps, DEFAULT_SWEEP_POLICY); },
    reason: () => String(rows.filter(r => r.step === "sweep.disposed" && r.pr_number === PR).at(-1)?.reason) };
}

const byPerson = (): PlanRepairFacts => ({ authorLogin: "a-person" });
const HISTORY = [...cleared("own-red", 40, 100), ...cleared("conflict", 300, 200)];

test("a person's red plan filing asks nobody until its author has had the learned deadline of a red check", async () => {
  const f = fixture(HISTORY, byPerson);
  await f.at(0);
  for (const minute of [5, 20, 39]) await f.at(minute);
  assert.deepEqual(f.asked, [], "no issue inside the learned 40 minutes");
  assert.match(f.reason(), /the needs-human issue waits until 2026-12-25T12:40:00\.000Z for their own push/);
  await f.at(41);
  assert.equal(f.asked.length, 1, "past the wait a person is asked, as before");
  assert.match(f.asked[0]!, /no remedy is left/);
  await f.at(60);
  assert.equal(f.asked.length, 1);
});

test("a push inside the wait means no issue is ever opened for the first head, and the new head gets its own wait", async () => {
  const f = fixture(HISTORY, byPerson);
  await f.at(0);
  await f.at(10);
  const pushed = filing({ headSha: PUSHED });
  await f.at(12, pushed);
  await f.at(45, pushed);
  assert.deepEqual(f.asked, []);
  await f.at(60, pushed);
  assert.equal(f.asked.length, 1, "the second head is still asked about once its own wait is over");
});

test("a filing the fleet wrote, an unknown author and an unreadable author are asked about at once", async () => {
  const cases: [string, () => PlanRepairFacts][] = [["fleet", () => ({ authorLogin: "remudero-fleet[bot]" })], ["unknown", () => ({})],
    ["unreadable", () => { throw new Error("HTTP 502"); }]];
  for (const [name, facts] of cases) {
    const f = fixture(HISTORY, facts);
    await f.at(0);
    await f.at(5);
    assert.equal(f.asked.length, 1, name);
    assert.equal(f.logged.includes("sweep.plan_repair.read_error"), name === "unreadable", name);
  }
});

test("with no learned deadline the issue is opened at once and the author is not read", async () => {
  const f = fixture([], byPerson);
  await f.at(0);
  await f.at(5);
  assert.equal(f.asked.length, 1);
  assert.equal(f.reads(), 0);
});

test("a deadline learned over days never holds the issue past the held-escalation limit", async () => {
  const f = fixture(cleared("own-red", 3 * 24 * 60, 100), byPerson);
  await f.at(0);
  const limit = HELD_ESCALATION_SLO_MS / MINUTE;
  await f.at(limit - 1);
  assert.deepEqual(f.asked, []);
  await f.at(limit + 1);
  assert.equal(f.asked.length, 1);
});

test("a filing red on its task ids waits too, though the pass first reads only the gate's hand-off log", async () => {
  const jobs: string[] = [], pulls: string[] = [];
  const { readPlanRepairFacts } = buildSweepEffects({
    owner: "o", repo: "r", repoRoot: "/unused", config: { root: "/unused" }, ledgerPath: "/unused/plan-author", runId: "plan-author",
    plan: { tasks: [], byId: new Map() }, log: () => {}, ciGateRequired: [],
    readPlanRepairLogImpl: async (args: readonly string[]) => { jobs.push(args[1]!); },
    ghJsonImpl: (args: readonly string[]) => { pulls.push(args[1]!); return { user: { login: "a-person" }, title: "plan: file one task" }; },
  } as unknown as Parameters<typeof buildSweepEffects>[0]);
  const f = fixture(HISTORY, readPlanRepairFacts!);
  const red = filing({ ciFailures: [{ name: "task-id-existence", logTail: "refused", statusDescription: "refused", jobId: "12345" }] });
  await f.at(0, red);
  for (const minute of [5, 20, 39]) await f.at(minute, red);
  assert.deepEqual(f.asked, [], "no issue inside the learned 40 minutes");
  assert.ok(jobs.length > 0 && pulls.length > 0, "the pass read the job log, and then the author");
  await f.at(41, red);
  assert.equal(f.asked.length, 1, "past the wait a person is asked, as before");
});
