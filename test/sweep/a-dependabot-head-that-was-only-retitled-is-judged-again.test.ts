import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, type OpenPrView } from "#src/lib/sweep.js";
import { writeLedger, type LedgerFixture } from "#test/helpers/ledger-fixture.js";

const OLD_HEAD = "5739d7d9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW_HEAD = "64a31f67bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TASK = "dep-review-PR21940";

function view(headSha: string): OpenPrView {
  return { prNumber: 21940, prUrl: "https://github.com/craigoley/remudero/pull/21940", headSha,
    isDependabot: true, autoMergeArmed: false, reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString() };
}

function decision(headSha: string, decided: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { run_id: "dep-review", task_id: TASK, step: "dep-review.decided", head_sha: headSha, decision: decided, ...extra };
}

/** The sweep's dep-review effect over a scratch ledger; `command` stands in for `rmd dep-review` and returns the rows it writes. */
function effects(t: TestContext, seed: Array<Record<string, unknown>>,
  command: (headSha: string) => Array<Record<string, unknown>>): (headSha: string) => Promise<unknown> {
  const ledger: LedgerFixture = writeLedger(seed, { scope: t });
  let head = NEW_HEAD;
  const built = buildSweepEffects({ owner: "craigoley", repo: "remudero", config: { root: ledger.dir, claudeBin: "/bin/true" } as Config,
    ledgerPath: ledger.path, runId: "SWEEP-retitled", plan: { tasks: [], byId: new Map() } as Plan,
    policy: DEFAULT_SWEEP_POLICY, log: () => {}, contributorAdmissionImpl: async () => {},
    depReviewCommandImpl: async () => { ledger.append(command(head)); return 1; } });
  return async (headSha) => { head = headSha; return built.depReview!(view(headSha), undefined); };
}

test("W1-T16489 criterion 1: a retitle-only dep-review run on a new head reads unknown, not the prior head's arm", async (t) => {
  const retitleOnly = (headSha: string) => [{ run_id: "dep-review", task_id: TASK, step: "dep-review.retitled", head_sha: headSha }];
  assert.equal(await effects(t, [decision(OLD_HEAD, "arm")], retitleOnly)(NEW_HEAD), "unknown");
  assert.equal(await effects(t, [decision(OLD_HEAD, "refuse", { route: "review" })], retitleOnly)(NEW_HEAD), "unknown",
    "an older head's route to the full review is not this head's either");
});

test("W1-T16489 criterion 2: invariant:same-head-decision-unchanged — a decision written at the current head is read as before", async (t) => {
  for (const [rows, expected] of [
    [[["arm", {}]], "arm"],
    [[["hold", {}]], "hold"],
    [[["escalate", {}]], "escalate"],
    [[["refuse", { route: "review" }]], "route-review"],
    [[["arm", {}], ["hold", {}]], "hold"],
  ] as const) {
    const judge = effects(t, [decision(OLD_HEAD, "escalate")],
      (headSha) => rows.map(([decided, extra]) => decision(headSha, decided, extra)));
    assert.equal(await judge(NEW_HEAD), expected);
  }
  const migrating = effects(t, [], (headSha) => [decision(headSha, "migrate"),
    { run_id: "dep-review", task_id: TASK, step: "dep-review.migrate.completed", head_sha: headSha }]);
  assert.equal(await migrating(NEW_HEAD), "migrate");
});
