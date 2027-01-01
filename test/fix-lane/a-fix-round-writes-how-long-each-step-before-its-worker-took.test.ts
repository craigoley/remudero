/**
 * A repair in its own process writes a sweep.fix.prepare_timing row for each step up to the lookup of the pull request's head
 * (W1-T13427). From there to its worker's start it wrote none, and in recent repairs that stretch was the longest. The steps
 * that make the round's checkout and read what the round starts from now write their rows too, and no decision changes.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { BuildSweepEffectsDeps } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { reviewFixDispatchFixture } from "#test/helpers/review-fix-dispatch-fixture.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

type Row = { step: string } & Record<string, unknown>;
const HEAD = "a".repeat(40);
const PR_URL = "https://github.com/acme/remudero/pull/15111";
const stagesOf = (rows: Row[]) => rows.filter((row) => row.step === "sweep.fix.prepare_timing" && String(row.stage).startsWith("round-")).map((row) => {
  assert.ok(typeof row.elapsed_ms === "number" && row.elapsed_ms >= 0, `${String(row.stage)} says how long it took`);
  return [row.stage, row.pr_number, row.head_sha];
});

function dispatcher(t: TestContext, over: Partial<BuildSweepEffectsDeps>) {
  const root = ownedFixtureDir(t, "fix-timing").dir;
  for (const sub of ["state/inflight", "repos/fixture", "tmp"]) mkdirSync(join(root, sub), { recursive: true });
  writeFileSync(join(root, "state", "ledger.ndjson"), "");
  return reviewFixDispatchFixture(root, HEAD, "W1-T15111", PR_URL, undefined, undefined, over);
}

test("a fix round writes a timing row for its checkout, its snapshot, the plan at the head and earlier work", async (t) => {
  const fixture = dispatcher(t, { resolveTaskContractAtHeadImpl: async () => { throw new Error("no such plan"); } });
  await assert.rejects(async () => fixture.effects.dispatchFix!(fixture.pr, { unmetCriteria: [] }), /no such plan/);
  assert.deepEqual(stagesOf(fixture.rows), ["round-checkout", "round-birth-snapshot", "round-head-contract"].map((stage) => [stage, 15111, HEAD]),
    "a step that fails is timed too");

  const whole = dispatcher(t, { resolveTaskContractAtHeadImpl: undefined });
  await whole.effects.dispatchFix!(whole.pr, { unmetCriteria: [] });
  assert.deepEqual(stagesOf(whole.rows).map(([stage]) => stage), ["round-checkout", "round-birth-snapshot", "round-prior-work"]);
});

test("a fix round writes a timing row for each read it makes before its worker starts", async (t) => {
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
  const rows: Row[] = [];
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "blocked by CI", floorDegraded: false, capped: false,
    keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: "failure" };
  const outcome = await runFixRung({
    taskId: "W1-T15111", runId: "W1-T15111-1", task: { id: "W1-T15111", title: "a timed round" }, prUrl: PR_URL, branch: "run-W1-T15111-1",
    worktreePath: gitRepo({ scope: t, kind: "fix-timing" }).dir, initialSessionId: "s", mount, settingsFile: "/tmp/none.json",
    config: {}, budgetUsd: 5, strikeCap: 1, initialReview: review,
    ciFailures: [{ name: "ci", logTail: "not ok 1 - x\n at (file:///w/remudero/test/one.test.ts:1:1)" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: "/tmp", reviewerMount: mount },
    deps: {
      spawn: async () => assert.fail("a round that takes main in starts no worker"),
      waitForCiGreen: async () => "green", runReview: async () => assert.fail("no review"), push: () => assert.fail("no push"), issues: {},
      ledgerPath: join(ownedFixtureDir(t, "fix-timing-ledger").dir, "ledger.ndjson"),
      log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); }, say: () => {}, account: (result: unknown) => result,
      captureWorktreeSnapshot: () => ({ headSha: HEAD, treeSha: "t" }),
      readRedBaseRefreshFacts: async () => ({ behindBy: 2, baseChangedFiles: ["test/one.test.ts"] }), updateBranch: async () => ({ ok: true }),
    },
  } as unknown as Parameters<typeof runFixRung>[0]);
  assert.equal(outcome.outcome, "base_refreshed");
  assert.deepEqual(stagesOf(rows), ["round-ledger", "round-tree-snapshot", "round-repair-history", "round-stand-down", "round-base-facts"]
    .map((stage) => [stage, 15111, HEAD]));
});
