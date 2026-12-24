import assert from "node:assert/strict";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { buildSweepEffects, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HEAD = "a".repeat(40);
const PER_PAGE = 100;
interface Run { id: number; name: string; status: string; conclusion: string }
const run = (id: number, name = `shard ${id}`): Run => ({ id, name, status: "completed", conclusion: "success" });
/** `count` check runs, the required ci-gate last. */
const runs = (count: number): Run[] => [...Array.from({ length: count - 1 }, (_, i) => run(i + 1)), run(count, "ci-gate")];

/** The production arm-evidence reader over a GitHub that serves `all` a page at a time and says there are `total`. */
function reader(t: TestContext, all: Run[], options: { total?: number; page?: (n: number) => Run[] } = {}) {
  const now = Date.now();
  const pr: OpenPrView = { prNumber: 18336, prUrl: "https://github.com/o/r/pull/18336", taskId: "W1-T18336", headSha: HEAD,
    checksState: "green", reviewState: "success", autoMergeArmed: false, lastActivityAt: new Date(now).toISOString(), priorStrikes: 0, unmetCriteria: [] };
  const ledger = writeLedger([{ ts: new Date(now - 60_000).toISOString(), run_id: "review", task_id: pr.taskId, step: "review.posted",
    pr_url: pr.prUrl, head_sha: HEAD, capped: false, plan_only: false }], { scope: t });
  const pages: number[] = [];
  const unreadable: string[] = [];
  const state = { base: "base-a" };
  const effects = buildSweepEffects({ owner: "o", repo: "r", config: { root: dirname(ledger.path) } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath: ledger.path, runId: "reader",
    log: (step, extra) => { if (step === "sweep.arm_evidence_unreadable") unreadable.push(String(extra?.reason)); },
    readJsonImpl: async (args) => {
      const path = args[1]!;
      if (path.endsWith("/pulls/18336")) return { number: 18336, state: "open", auto_merge: null, merged: false, draft: false,
        head: { sha: HEAD }, base: { sha: state.base, ref: "main" }, mergeable: true, mergeable_state: "clean" };
      if (path.includes("/protection/")) return { contexts: ["ci-gate"] };
      if (path.includes("/check-runs?")) {
        const n = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
        pages.push(n);
        return { total_count: options.total ?? all.length, check_runs: options.page?.(n) ?? all.slice((n - 1) * PER_PAGE, n * PER_PAGE) };
      }
      if (path.endsWith("/status")) return { sha: HEAD, total_count: 1, statuses: [{ context: "remudero-review", state: "success" }] };
      throw new Error(`unexpected read ${path}`);
    } });
  return { pr, ledger, pages, unreadable, state, now, read: () => effects.readArmFacts!(pr), readArmFacts: effects.readArmFacts };
}

test("W1-T18336 criterion 1: a required check on the second page of check runs counts in the arm evidence", async (t) => {
  const r = reader(t, runs(104));
  const facts = await r.read();
  assert.equal(facts?.checksGreen, true, r.unreadable.join());
  assert.deepEqual(r.pages, [1, 2]);
});

test("W1-T18336 criterion 2: a failed arm on a head with more than 100 check runs is tried again once main has moved", async (t) => {
  const r = reader(t, runs(104));
  let arms = 0;
  const deps: SweepDeps = { ledgerPath: r.ledger.path, runId: "arm", now: () => r.now, readArmFacts: r.readArmFacts,
    arm: () => { arms++; return { outcome: "arm-error-ignored", failureClass: "unknown" }; },
    close: () => {}, dispatchFix: () => {}, escalate: () => {} };
  await runSweep([r.pr], deps);
  await runSweep([r.pr], deps);
  const before = arms;
  r.state.base = "base-b";
  await runSweep([r.pr], { ...deps, runId: "arm-again" });
  assert.equal(arms, before + 1);
});

test("W1-T18336 criterion 3: invariant:short-read-refuses — rows still fewer than the total leave the evidence unreadable", async (t) => {
  const all = runs(104);
  await t.test("a page that adds no new run ends the reading", async (sub) => {
    const r = reader(sub, all, { total: 304, page: () => all.slice(0, PER_PAGE) });
    assert.equal(await r.read(), undefined);
    assert.deepEqual(r.pages, [1, 2]);
    assert.match(r.unreadable[0]!, /incomplete head-specific arm evidence/);
  });
  await t.test("the last page the total allows is the last one read", async (sub) => {
    const r = reader(sub, all, { total: 150 });
    assert.equal(await r.read(), undefined);
    assert.deepEqual(r.pages, [1, 2]);
  });
});

test("W1-T18336 criterion 4: invariant:one-page-one-read — check runs that fit in one page cost one read", async (t) => {
  for (const count of [3, PER_PAGE]) {
    const r = reader(t, runs(count));
    assert.equal((await r.read())?.checksGreen, true);
    assert.deepEqual(r.pages, [1]);
  }
});
