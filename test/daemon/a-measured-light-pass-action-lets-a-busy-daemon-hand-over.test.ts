import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runDaemon, type DaemonDeps, type DaemonFreshness } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { detachSweepAction, LIGHT_PASS_WALK_LIMIT_MS } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// OBSERVED 2026-12-22: three of the four freshness decisions of one daemon life deferred with "no measured length covers the
// light-pass-action in flight", so seven merged review fixes waited for an idle moment a busy night does not bring.

const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-pass-handover-`));
after(() => rmSync(root, { recursive: true, force: true }));
const STALE: DaemonFreshness = { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40),
  changes: [{ sha: "b".repeat(40), subject: "feat: x", files: ["src/lib/inbox.ts"] }] };
type Row = { step: string } & Record<string, unknown>;

/** The daemon's first freshness decision with one light-pass action of `ageMs` in flight, and whether a standby was started. */
async function decide(ageMs: number): Promise<{ decision: Row; begun: string[] }> {
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "[]\n");
  const rows: Row[] = [];
  const begun: string[] = [];
  let finish!: () => void;
  let stop = false;
  detachSweepAction(new Promise<void>((resolve) => { finish = resolve; }),
    { actionKind: "light-pass-action", taskId: "PR-1", startedAtMs: Date.now() - ageMs });
  const run = runDaemon(loadPlan(plan), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(),
    loadedCodeSha: "a".repeat(40), refreshMerged: () => () => false, checkStop: () => (stop ? "cleanup" : undefined),
    checkFreshness: () => STALE, sleep: async () => { await delay(1); }, readLedgerLines: () => [],
    runOne: async () => assert.fail("the empty plan cannot dispatch"),
    handoff: {
      enabled: () => true, headroom: () => ({ ok: true, detail: "fixture: 8 GiB free" }),
      begin: async (sha: string) => { begun.push(sha); return undefined; },
    },
    log: (step, extra) => { rows.push({ step, ...extra }); },
  } as DaemonDeps, { pollIntervalMs: 5, freshnessMinLifetimeMs: 0, sweepWallClockBoundMs: 50 });
  try {
    for (let i = 0; i < 2000 && !rows.some((row) => row.step === "daemon.freshness_decision"); i++) await delay(2);
  } finally {
    stop = true;
    finish();
    await run;
  }
  const decision = rows.find((row) => row.step === "daemon.freshness_decision");
  assert.ok(decision, "the daemon decided");
  return { decision, begun };
}

// W1-T19780 replaces criteria 2 and 3 of W1-T17813: since W1-T19778 a walk is left behind at its limit, so an action no finished
// one covers has a longest wait after all, and one past the limit may change nothing any more.
test("W1-T19780: with no finished light-pass action to measure, the walk limit is the longest wait and a busy daemon hands over", async () => {
  const { decision, begun } = await decide(0);
  assert.equal(decision.action, "restart", String(decision.reason));
  assert.match(String(decision.reason), /^busy, but a safe handover is available/);
  assert.match(String(decision.reason), new RegExp(`predicted wait ${LIGHT_PASS_WALK_LIMIT_MS} ms fits its limit`));
  assert.deepEqual(begun, ["b".repeat(40)]);
});

test("W1-T17813 criterion 1: a busy daemon hands over while a light-pass action no older than a finished one is in flight", async () => {
  detachSweepAction(Promise.resolve(), { actionKind: "light-pass-action", taskId: "PR-2", startedAtMs: Date.now() - 60_000 });
  await delay(1);
  const { decision, begun } = await decide(1_000);
  assert.equal(decision.action, "restart", String(decision.reason));
  assert.match(String(decision.reason), /^busy, but a safe handover is available/);
  assert.deepEqual(begun, ["b".repeat(40)]);
});

test("W1-T19780: an action older than every finished one waits no longer than the rest of the walk limit", async () => {
  const { decision } = await decide(LIGHT_PASS_WALK_LIMIT_MS - 300_000);
  assert.equal(decision.action, "restart", String(decision.reason));
  const wait = Number(/predicted wait (\d+) ms/.exec(String(decision.reason))?.[1]);
  assert.ok(wait > 0 && wait <= 300_000, `the predicted wait was ${wait}`);
});

test("W1-T19780: a light-pass action past the walk limit is not work a restart waits for", async () => {
  const { decision } = await decide(LIGHT_PASS_WALK_LIMIT_MS);
  assert.equal(decision.action, "restart", String(decision.reason));
  assert.doesNotMatch(String(decision.reason), /^busy/);
});
