// W1-T19003: the arm evidence of a repository that keeps its required checks in a ruleset, driven through the production reader.
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { buildSweepEffects, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HEAD = "a".repeat(40);
const NOW = Date.now();
const PR: OpenPrView = { prNumber: 19003, prUrl: "https://github.com/o/r/pull/19003", taskId: "W1-T19003", headSha: HEAD, checksState: "pending",
  checksPendingSince: new Date(NOW - 24 * 3_600_000).toISOString(), reviewState: "success", autoMergeArmed: false,
  lastActivityAt: new Date(NOW).toISOString(), priorStrikes: 0, unmetCriteria: [] };
const notProtected = (): never => { throw new Error("Command failed: gh api\ngh: Branch not protected (HTTP 404)"); };
const ruleset = (...names: string[]) => [{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: names.map((context) => ({ context })) } }];

/** A GitHub whose `main` answers the two questions about required checks as given; `green` checks passed on the head. */
function reader(t: TestContext, o: { classic?: () => unknown; rules?: () => unknown; green?: string[] }) {
  const ledger = writeLedger([{ ts: new Date(NOW - 60_000).toISOString(), run_id: "review", task_id: PR.taskId, step: "review.posted",
    pr_url: PR.prUrl, head_sha: HEAD, capped: false, plan_only: false }], { scope: t });
  const unreadable: string[] = [];
  const green = o.green ?? ["verify", "lint"];
  const { readArmFacts } = buildSweepEffects({ owner: "o", repo: "r", config: { root: dirname(ledger.path) } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath: ledger.path, runId: "reader",
    log: (step, extra) => { if (step === "sweep.arm_evidence_unreadable") unreadable.push(String(extra?.reason)); },
    readJsonImpl: async (args) => {
      const path = args[1]!;
      if (path.endsWith("/pulls/19003")) return { number: 19003, state: "open", auto_merge: null, merged: false, draft: false,
        head: { sha: HEAD }, base: { sha: "base", ref: "main" }, mergeable: true, mergeable_state: "clean" };
      if (path.includes("/branches/main/protection/")) return (o.classic ?? notProtected)();
      if (path.includes("/rules/branches/main")) return (o.rules ?? (() => ruleset("verify", "lint", "remudero-review")))();
      if (path.includes("/check-runs?")) return { total_count: green.length, check_runs: green.map((name, id) => ({ id, name, status: "completed", conclusion: "success" })) };
      if (path.endsWith("/status")) return { sha: HEAD, total_count: 1, statuses: [{ context: "remudero-review", state: "success" }] };
      throw new Error(`unexpected read ${path}`);
    } });
  return { ledger, unreadable, readArmFacts: readArmFacts!, read: () => readArmFacts!(PR) };
}

test("W1-T19003 criterion 1: a branch whose required checks are in a ruleset gives arm evidence, and every one of them counts", async (t) => {
  const all = reader(t, {});
  assert.equal((await all.read())?.checksGreen, true, all.unreadable.join());
  const missing = reader(t, { green: ["verify"] });
  assert.equal((await missing.read())?.checksGreen, false, "lint is required by the ruleset and has not passed");
  assert.deepEqual([...all.unreadable, ...missing.unreadable], []);
});

test("W1-T19003 criterion 2: a pull request there whose checks passed no longer waits for CI", async (t) => {
  const pass = async (r: ReturnType<typeof reader>): Promise<string[]> => {
    const steps: string[] = [];
    const deps: SweepDeps = { ledgerPath: r.ledger.path, runId: "arm", now: () => NOW, readArmFacts: r.readArmFacts, log: (step) => { steps.push(step); },
      arm: () => ({ outcome: "arm-error-ignored", failureClass: "unknown" }), close: () => {}, dispatchFix: () => {}, escalate: () => {} };
    await runSweep([PR], deps);
    return steps.filter((step) => step === "sweep.stale_pending_cleared");
  };
  assert.deepEqual(await pass(reader(t, {})), ["sweep.stale_pending_cleared"]);
  assert.deepEqual(await pass(reader(t, { green: ["verify"] })), []);
});

test("W1-T19003 criterion 3: without a readable list of required checks there is no arm evidence", async (t) => {
  const cases: Record<string, Parameters<typeof reader>[1]> = {
    "neither source can be read": { rules: () => { throw new Error("HTTP 502"); } },
    "the rules require no check": { rules: () => [{ type: "pull_request" }] },
    "the rules hold no list": { rules: () => ({ message: "Not Found" }) },
    "the ruleset names nothing": { rules: () => ruleset() },
    "classic protection names nothing": { classic: () => ({ contexts: [], checks: [] }) },
    "classic protection cannot be read, and the rules are not asked instead": { classic: () => { throw new Error("HTTP 502"); } },
  };
  for (const [name, answers] of Object.entries(cases)) {
    const r = reader(t, answers);
    assert.equal(await r.read(), undefined, name);
    assert.equal(r.unreadable.length, 1, `${name}: one row says why`);
  }
});
