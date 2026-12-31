// W1-T13983 lets a planned exit become a pending container rebuild, on the premise that nothing runs at such an exit. Since
// W1-T9114 an exit leaves its builds running and a rebuild waits for them, so with a build running no deploy tick could take the
// offer: the daemon waited a whole tick, then booted cold, because a pending rebuild also starts no standby.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HandoffAttempt, HandoffSlot } from "#src/lib/daemon-handoff.js";
import { runDaemon } from "#src/lib/daemon.js";
import type { FreshnessRebuildHandoff, FreshnessRebuildState } from "#src/lib/deployer.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TICK_MS = 300_000;
const result = (id: string): RunResult => ({ taskId: id, runId: id, merged: false, verdict: "no_pr", costUsd: 0 });

/** A daemon that decides to restart for new code while a rebuild is pending; `builds` run as children and never end. */
async function plannedExit(t: TestContext, builds: string[]) {
  const dir = ownedFixtureDir(t, "rebuild-offer").dir;
  const path = join(dir, "tasks.yaml");
  writeFileSync(path, ["A", ...builds.filter((id) => id !== "A")].map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const rows: Array<Record<string, unknown>> = [];
  const offers: FreshnessRebuildHandoff[] = [];
  const begun: string[] = [];
  const settle: Array<() => void> = [];
  const rebuildState: FreshnessRebuildState = {
    pending: () => ({ reason: "restart-deferred-fit", since_ms: 1 }), setPending: () => {},
    handoff: () => offers.at(-1), setHandoff: (offer) => { if (offer) offers.push(offer); }, cadenceMs: () => TICK_MS,
  };
  const standby: HandoffAttempt = { runId: "standby-1", pid: 4242, slot: { dir: "/slots/b", sha: "b".repeat(40) } as HandoffSlot,
    ready: async () => true, yieldTo: () => {}, abort: () => {} };
  let now = Date.now(), started = 0;
  const summary = await Promise.race([runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    rebuildState, now: () => new Date(now), loadedCodeSha: "a".repeat(40),
    refreshMerged: () => () => builds.length === 0, checkStop: () => undefined, readLedgerLines: () => [],
    checkFreshness: () => started < builds.length ? { stale: false } : { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40) },
    runChildAdoptable: () => true,
    handoff: { enabled: () => true, headroom: () => ({ ok: true, detail: "room" }), begin: async (sha) => { begun.push(sha); return standby; } },
    sleep: async (ms) => { now += ms; await delay(1); },
    runOne: (id, options) => {
      started++;
      const settled = new Promise<RunResult>((done) => { settle.push(() => done(result(id))); });
      options!.onChild!({ started: true, runId: id, dir, pid: process.pid, settled,
        abort: async () => { throw new Error("a planned exit never aborts a child"); } });
      return settled;
    },
    log: (step, extra) => { rows.push({ step, ...extra }); },
  }, { laneCount: 2, pollIntervalMs: 1_000, freshnessMinLifetimeMs: 0 }), delay(10_000, undefined, { ref: false })]);
  for (const done of settle) done();
  assert.ok(summary, "the daemon exits");
  const row = (step: string) => rows.find((r) => r.step === step);
  return { summary, offers, begun, row };
}

test("an exit that leaves builds running hands over to a standby instead of waiting for a pending rebuild", async (t) => {
  const h = await plannedExit(t, ["A", "B"]);
  assert.equal(h.summary.stopReason, "stale");
  assert.deepEqual(h.row("daemon.freshness_exit")?.children_left_running, ["A", "B"]);
  assert.deepEqual(h.offers, [], "no deploy tick could take the offer while a build runs");
  assert.equal(h.row("daemon_selfrestart_for_freshness")?.rebuild_handoff_lapsed, undefined, "so nothing was waited for");
  assert.deepEqual(h.begun, ["b".repeat(40)], "a standby boots during the drain, as with no rebuild pending");
  assert.equal(h.summary.handedOff, true);
});

test("an exit with no build running is still offered to the pending rebuild", async (t) => {
  const h = await plannedExit(t, []);
  assert.equal(h.summary.stopReason, "stale");
  assert.deepEqual(h.row("daemon.freshness_exit")?.children_left_running, []);
  assert.equal(h.offers.length, 1);
  assert.deepEqual(h.begun, [], "the rebuild boots the new code, so no standby does");
});
