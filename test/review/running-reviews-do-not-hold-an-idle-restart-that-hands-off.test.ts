/**
 * W1-T19451 — with a handoff the old daemon works until its standby is ready, and the next daemon adopts each running
 * review child. Such a review therefore no longer holds an idle restart; one the next daemon would leave behind still does.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runDaemon, type DaemonDeps, type DaemonFreshness } from "#src/lib/daemon.js";
import { FRESHNESS_COALESCE_WINDOW_MS } from "#src/lib/deploy-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import { recordChildAdmissionReading, resetPrecedenceReadings } from "#src/lib/review-precedence.js";
import { RUN_CHILD_SCHEMA, writeSpec, writeStatus, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { adoptRunChildren, runChildAdoptableAt } from "#src/lib/run-child.js";
import { adoptChildWork, resetChildWork } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MINUTE = 60_000;
const START = Date.parse("2026-12-21T00:00:00Z");
const QUIET = FRESHNESS_COALESCE_WINDOW_MS.value / MINUTE;
const INSTANCE = "w1-t19451";
const GENERATION = { containerId: "host", initStart: "proc:1" };
const LIVE = 424_242;
const probe: RunChildProbe = {
  process: (pid) => pid === LIVE ? { state: "alive", start: "proc:7" } : { state: "gone" }, generation: () => GENERATION,
};

interface Replay {
  handoff?: boolean;
  mode?: "on" | "shadow" | "off";
  /** What each running review's run directory holds. */
  reviews: readonly ("live" | "dead" | "torn")[];
  /** Green pull requests that wait for review at each pass. */
  waiting?: readonly number[];
}

/** An idle daemon that main moves past ten minutes after its boot, with review children running all the while. */
async function idleDaemon(t: TestContext, input: Replay) {
  resetPrecedenceReadings();
  resetChildWork();
  t.after(() => { resetPrecedenceReadings(); resetChildWork(); });
  const root = ownedFixtureDir(t, "idle-restart-handoff").dir;
  const stateDir = join(root, "state");
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  input.reviews.forEach((kind, index) => {
    const runId = `work-review-${index}`, dir = join(stateDir, "runs", runId), headSha = `${index}`.repeat(40);
    mkdirSync(dir, { recursive: true });
    writeSpec(dir, { schema: RUN_CHILD_SCHEMA, runId, taskId: `PR-${index}`, instance: INSTANCE, engine: { sha: "abc", sourceHash: "hash" },
      planSnapshotPath: join(stateDir, "plan.json"), reservationId: `res-${index}`, options: {}, work: { kind: "review", prNumber: 100 + index, headSha } } as never);
    writeStatus(dir, { schema: RUN_CHILD_SCHEMA, runId, identity: { pid: kind === "dead" ? LIVE + 1 : LIVE, startTicks: "proc:7", containerGeneration: GENERATION },
      engineSha: "abc", entryKind: "bundle", phase: "review:reviewing", heartbeatAt: 0, state: "running" });
    if (kind === "torn") writeFileSync(join(dir, "spec.json"), "{");
    void adoptChildWork({ runId, taskId: `PR-${index}`, work: { kind: "review", prNumber: 100 + index, headSha }, settled: new Promise(() => {}) }, () => {});
  });
  let nowMs = START;
  const minute = () => (nowMs - START) / MINUTE;
  const decisions: ({ minute: number } & Record<string, unknown>)[] = [];
  const summary = await runDaemon(loadPlan(plan), {
    ...hostIndependentDaemonDeps(),
    plainBackfill: { stateDir, readProposals: () => [] },
    refreshMerged: () => () => true,
    runOne: async (taskId) => ({ taskId, runId: "unused", merged: true, costUsd: 0, verdict: "merged" }),
    now: () => new Date(nowMs),
    sleep: async () => { nowMs += MINUTE; },
    sweep: async () => {
      const waiting = input.waiting ?? [];
      const since = new Date(nowMs - MINUTE).toISOString();
      recordChildAdmissionReading(nowMs,
        waiting.map((pr) => ({ step: "sweep.disposed", pr_number: pr, blocker: "awaiting-review", blocker_since: since, head_sha: `h${pr}` })),
        waiting.map((pr) => ({ prNumber: pr, headSha: `h${pr}`, checksState: "green" })), [], { reason: "backlog-not-sustained" });
      return {};
    },
    checkStop: () => minute() >= 80 ? "80 minutes replayed" : undefined,
    checkFreshness: (): DaemonFreshness => minute() < 10 ? { stale: false }
      : { stale: true, oldSha: "a0", newSha: "a1", changes: [{ sha: "a1", files: ["src/lib/daemon.ts"] }] },
    readLedgerLines: () => [],
    ...(input.handoff === undefined ? {} : { handoff: { enabled: () => input.handoff!, begin: async () => undefined } }),
    runChildAdoptable: runChildAdoptableAt({ stateRoot: stateDir, readMode: () => input.mode ?? "on", probe, instance: () => INSTANCE, settledRunIds: new Set() }),
    log: (step, extra = {}) => { if (step === "daemon.freshness_decision") decisions.push({ minute: minute(), ...extra }); },
  } as DaemonDeps, { sweepWallClockBoundMs: 24 * 60 * MINUTE });
  assert.equal(summary.stopReason, "stale", "the replay ends in the freshness restart");
  return { stateDir, decisions, restartedAt: minute(), quietEndsAt: decisions[0]!.minute + QUIET, held: decisions.filter((row) => row.held_by === "review_queue") };
}

test("W1-T19451 criterion 1: an idle daemon that hands off restarts while only running reviews remain", async (t) => {
  const run = await idleDaemon(t, { handoff: true, reviews: ["live", "live"] });
  assert.deepEqual(run.held, [], "no running review held the restart");
  assert.equal(run.restartedAt, run.quietEndsAt, "it restarts when the quiet window ends");
  const last = run.decisions.at(-1)!;
  assert.deepEqual([last.action, last.reviews_running, last.reviews_adoptable], ["restart", 2, 2]);
  // The next daemon's boot takes both reviews over, so each one finishes under it.
  const adopted = adoptRunChildren({ stateRoot: run.stateDir, instance: INSTANCE, log: () => {}, settledRunIds: new Set() },
    { probe, watch: false, reserve: () => undefined });
  for (const child of adopted) child.detach?.();
  assert.deepEqual(adopted.map((child) => [child.runId, child.work?.kind]).sort(), [["work-review-0", "review"], ["work-review-1", "review"]]);
  // Beside a review it would leave behind, only that one holds, and the row tells the two apart.
  const mixed = await idleDaemon(t, { handoff: true, reviews: ["live", "dead"] });
  assert.deepEqual([mixed.held[0]?.reviews_running, mixed.held[0]?.reviews_adoptable], [2, 1]);
  assert.match(String(mixed.held[0]!.reason), /\b1 review\(s\) run/);
});

test("W1-T19451 criterion 2: without a handoff, running reviews hold the idle restart as before", async (t) => {
  for (const handoff of [false, undefined]) {
    const run = await idleDaemon(t, { ...(handoff === undefined ? {} : { handoff }), reviews: ["live", "live"] });
    assert.ok(run.held.length > 0, `handoff ${String(handoff)}`);
    assert.equal(run.restartedAt, run.quietEndsAt + 30, "the hold ends at its own limit");
    assert.ok(run.decisions.every((row) => row.reviews_running === 2 && !("reviews_adoptable" in row)));
  }
});

test("W1-T19451 criterion 3: green heads that wait for review hold the idle restart with or without a handoff", async (t) => {
  for (const handoff of [true, false]) {
    const run = await idleDaemon(t, { handoff, reviews: ["live"], waiting: [7, 8] });
    assert.ok(run.held.length > 0, `handoff ${handoff}`);
    assert.ok(run.held.every((row) => row.reviews_waiting === 2));
    assert.equal(run.restartedAt, run.quietEndsAt + 30);
  }
});

test("W1-T19451 criterion 4: a running review the next daemon would not adopt holds the idle restart", async (t) => {
  const cases: [string, Replay][] = [
    ["mode shadow", { reviews: ["live"], mode: "shadow" }],
    ["mode off", { reviews: ["live"], mode: "off" }],
    ["no live process beside one it adopts", { reviews: ["live", "dead"] }],
    ["an unreadable spec", { reviews: ["torn"] }],
  ];
  for (const [name, replay] of cases) {
    const run = await idleDaemon(t, { ...replay, handoff: true });
    assert.ok(run.held.length > 0, name);
    assert.equal(run.restartedAt, run.quietEndsAt + 30, name);
  }
});
