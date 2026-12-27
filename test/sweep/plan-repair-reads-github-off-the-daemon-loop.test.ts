// The plan repair steps read GitHub with a synchronous `gh` call, which held the daemon's loop for up to 2.3 s at a time on
// 2026-12-27. Each test holds the awaited read open and checks that the loop still turns.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, type OpenPrView } from "#src/lib/sweep.js";

const PULL = "api repos/acme/remudero/pulls/7001";
const PR = { prNumber: 7001, prUrl: "https://github.com/acme/remudero/pull/7001", headSha: "a".repeat(40), headRefName: "file-plan-task",
  reviewState: "success", checksState: "red", mergeState: "clean", mergeable: true, unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: "2027-01-15T07:00:00.000Z", autoMergeArmed: false, changedFiles: ["plan/tasks.d/W1-T1.yaml"] } as OpenPrView;

/** The sweep's real steps, with every awaited read held open until the test answers it. */
function world() {
  const asked: string[] = [];
  let answer!: (value: unknown) => void;
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", config: { root: "/nonexistent-rmd-plan-reads" } as Config,
    ledgerPath: "/nonexistent-rmd-plan-reads/ledger.ndjson", runId: "SWEEP-PLAN-READS",
    plan: { tasks: [], byId: new Map() }, log: () => {}, policy: DEFAULT_SWEEP_POLICY,
    dispatchFixPreflightStandDownImpl: async () => false, lintPlanForReviewImpl: async () => ({ ok: true }),
    readJsonImpl: (args: string[]) => { asked.push(args.join(" ")); return new Promise((resolve) => { answer = resolve; }); },
  } as unknown as Parameters<typeof buildSweepEffects>[0]);
  return { asked, effects, answer: (value: unknown) => answer(value) };
}
const loopTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("the facts of a plan repair are read while the loop goes on", async () => {
  const f = world();
  const facts = f.effects.readPlanRepairFacts!(PR);
  await loopTurn();
  assert.deepEqual(f.asked, [PULL], "the read is open while the loop turns");
  f.answer({ user: { login: "someone" }, title: "chore(plan): file one task", head: { sha: PR.headSha, ref: PR.headRefName, repo: { full_name: "acme/remudero" } } });
  assert.deepEqual(await facts, { authorLogin: "someone", title: "chore(plan): file one task", headRepoFork: false });
});

test("the file statuses of a pull request are read while the loop goes on", async () => {
  const f = world();
  const statuses = f.effects.readPrFileStatuses!(PR);
  await loopTurn();
  assert.equal(f.asked.length, 1);
  assert.match(f.asked[0]!, /^api --paginate --slurp repos\/acme\/remudero\/pulls\/7001\/files\?per_page=/);
  f.answer([[{ filename: "plan/tasks.d/W1-T1.yaml", status: "added" }]]);
  assert.deepEqual((await statuses).map((row) => [row.filename, row.status]), [["plan/tasks.d/W1-T1.yaml", "added"]]);
});

for (const step of ["dispatchPlanGateRound", "repairPlanFilingLint"] as const) {
  test(`${step} looks at the live head while the loop goes on`, async () => {
    const f = world();
    const round = f.effects[step]!(PR) as Promise<{ outcome: string; reason?: string }>;
    let ended: unknown;
    void round.then((outcome) => { ended = outcome; }, (error: unknown) => { ended = error; });
    while (f.asked.length === 0 && ended === undefined) await loopTurn();
    assert.deepEqual([f.asked, ended], [[PULL], undefined], "the read is open while the loop turns");
    f.answer({ head: { ref: PR.headRefName, sha: "b".repeat(40) }, user: { login: "remudero-fleet[bot]" }, title: "t", body: "b" });
    assert.match((await round).reason!, /head or author changed/, "a head that moved ends the round");
  });
}
