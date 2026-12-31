// W1-T19780: on 2026-12-28 two walks of a light pass hung for two hours. Each restart decision of that time was put off for
// them, and questions started after the decision added to the wait.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { createDaemonRetirement } from "#src/cli/commands/daemon.js";
import type { LightPassScope, RestartAdmission } from "#src/lib/daemon.js";
import {
  DEFAULT_SWEEP_POLICY, detachSweepAction, drainDetachedSweepActions, LIGHT_PASS_WALK_LIMIT_MS, resetEligibilityRefreshes,
  restartDrainInventory, restartInterruptibleDetachedActionCount, startEligibilityRefreshes, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

const HEAD = "5e".repeat(20);
const MINUTE = 60_000;

/** An action that never settles by itself, `ageMs` old; `end` lets the test process go. */
function hanging(actionKind: "light-pass-action" | "fix-dispatch", ageMs: number): { end: () => Promise<void> } {
  let finish!: () => void;
  detachSweepAction(new Promise<void>((resolve) => { finish = resolve; }), { actionKind, taskId: `PR-${actionKind}`, startedAtMs: Date.now() - ageMs });
  return { end: async () => { finish(); await setImmediate(); } };
}

test("W1-T19780: invariant:a-hanging-action-holds-back-no-restart — the drain lets go of a walk past its limit and names why", async () => {
  const old = hanging("light-pass-action", LIGHT_PASS_WALK_LIMIT_MS);
  try {
    assert.equal(restartInterruptibleDetachedActionCount(), 0);
    assert.deepEqual(restartDrainInventory(), []);
    const reasons: string[] = [];
    const stragglers = await drainDetachedSweepActions({ boundMs: 60_000, freshness: true, onRelease: (action) => { reasons.push(action.reason); } });
    assert.deepEqual(stragglers, [], "the drain ends at once");
    assert.deepEqual(reasons, ["a walk left behind at its limit is redone after restart"]);
  } finally { await old.end(); }
});

test("W1-T19780: a younger walk and a repair of any age are still waited for", async () => {
  const young = hanging("light-pass-action", LIGHT_PASS_WALK_LIMIT_MS - MINUTE);
  const repair = hanging("fix-dispatch", 3 * LIGHT_PASS_WALK_LIMIT_MS);
  try {
    assert.equal(restartInterruptibleDetachedActionCount(), 2);
    assert.equal((await drainDetachedSweepActions({ boundMs: 5, freshness: true })).length, 2);
  } finally { await young.end(); await repair.end(); }
});

async function asked(extra: Partial<SweepDeps>): Promise<number> {
  resetEligibilityRefreshes();
  let asks = 0;
  const now = Date.now();
  const pr: OpenPrView = { prNumber: 7, prUrl: "https://github.com/o/r/pull/7", taskId: "W1-T17750", headSha: HEAD, headRefName: "run-W1-T17750-1",
    reviewInputDigest: `v2:${HEAD}`, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    isPlanFiling: false, priorReviewAttemptsForInput: 0, mergeState: "clean", lastActivityAt: new Date(now - MINUTE).toISOString(),
    createdAt: new Date(now - 60 * MINUTE).toISOString() };
  await startEligibilityRefreshes([pr], { refreshHeadAtEligibility: async () => { asks++; return { outcome: "not-due", why: "fixture" }; }, ...extra },
    DEFAULT_SWEEP_POLICY, now, [], { delivered: new Map(), refused: new Map(), pendingProofHolds: new Map(), retryableThrows: new Map(),
      retryableThrowCounts: new Map() } as unknown as Parameters<typeof startEligibilityRefreshes>[5]);
  resetEligibilityRefreshes();
  return asks;
}

test("W1-T19780: a decided restart starts no new refresh question, in a light and in a full pass", async () => {
  assert.equal(await asked({}), 1, "positive control: the head is due");
  assert.equal(await asked({ restartAdmission: Object.assign(() => true, { heldBy: "restart likely" }) }), 1, "a restart that is only likely asks on");
  assert.equal(await asked({ restartAdmission: Object.assign(() => true, { decided: true as const }) }), 0);
  assert.equal(await asked({ continueReviewAdmissions: Object.assign(() => true, { restartDecided: () => true }) }), 0);
});

test("W1-T19780: the scope the daemon hands a light pass still says that a restart is decided", () => {
  const scope: LightPassScope = { reviewOnly: false, admit: Object.assign(() => true, { decided: true as const }) };
  const undecided: RestartAdmission = () => true;
  assert.equal(createDaemonRetirement(() => {}).lightPassScope(scope).admit?.decided, true);
  assert.equal(createDaemonRetirement(() => {}).lightPassScope({ reviewOnly: false, admit: undecided }).admit?.decided, undefined);
});
