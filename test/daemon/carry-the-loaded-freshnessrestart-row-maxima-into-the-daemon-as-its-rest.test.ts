import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import { freshnessRestartLadder, freshnessRestartOpts } from "#src/cli/commands/daemon.js";
import { runDaemon, type DaemonFreshness, type DaemonOpts } from "#src/lib/daemon.js";
import { DEFAULT_RESTART_BOUND_CAPS, type DeployWorthChange } from "#src/lib/deploy-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import { loadPolicy, policyPath, validatePolicy } from "#src/lib/policy.js";
import { trackInFlightReview } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const POLICY_PATH = policyPath(REPO_ROOT);
const iso = (ms: number) => new Date(ms).toISOString();

function rawPolicy() {
  return parseYaml(readFileSync(POLICY_PATH, "utf8")) as {
    freshnessRestart: Partial<Record<string, { value: number; max: number }>>;
  };
}

/** Five handed-off cycles with a 5 min restart cost and a 1 min waiting cost over 4 h of staleness. */
function measuredCycles(nowMs: number): string[] {
  return Array.from({ length: 5 }, (_, i) => {
    const exitMs = nowMs - (5 - i) * 6 * HOUR;
    const startedMs = exitMs + MINUTE / 2;
    const firstVerdictMs = startedMs + 2 * MINUTE;
    return JSON.stringify({
      ts: iso(firstVerdictMs), step: "daemon.restart_cycle", handed_off: true,
      first_material_change_at: iso(exitMs - 4 * HOUR), exit_at: iso(exitMs), started_at: iso(startedMs),
      first_verdict_at: iso(firstVerdictMs), verdict_gap_ms: 3 * MINUTE, waiting_cost_ms: MINUTE,
      yield_to_first_tick_ms: 2 * MINUTE,
    });
  });
}

async function busyDaemonRestart(opts: DaemonOpts, changeClass: "reviewer" | "loop" = "reviewer") {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}restart-caps-`));
  const tasks = join(dir, "tasks.yaml");
  writeFileSync(tasks, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  let release!: () => void;
  void trackInFlightReview(new Promise<void>((resolve) => { release = resolve; }), { taskId: "A", prNumber: 1 });
  const startMs = Date.now();
  const ledger = measuredCycles(startMs);
  let nowMs = startMs;
  let restart: { elapsedMs: number; fields: Record<string, unknown> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const change: DeployWorthChange = {
    sha: "a".repeat(40), subject: "fix: pending change",
    files: [changeClass === "reviewer" ? "src/lib/review.ts" : "src/lib/daemon.ts"], changeClass,
  };
  const freshness: DaemonFreshness = { stale: true, oldSha: "b".repeat(40), newSha: change.sha, changes: [change] };
  try {
    const summary = await runDaemon(loadPlan(tasks), {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => true,
      runOne: async () => assert.fail("the busy daemon should only judge freshness"),
      now: () => new Date(nowMs),
      sleep: async () => { nowMs += 5 * MINUTE; },
      checkStop: () => nowMs > startMs + 24 * HOUR ? "fixture elapsed" : undefined,
      sweep: async () => ({}),
      checkFreshness: () => freshness,
      readLedgerLines: () => ledger,
      handoff: { enabled: () => true, begin: async () => undefined },
      log: (step, fields = {}) => {
        if (step === "daemon.freshness_decision" && fields.action === "restart" && !restart) {
          restart = { elapsedMs: nowMs - startMs, fields };
          timer = setTimeout(release, 5);
        }
      },
    }, { sweepWallClockBoundMs: 24 * HOUR, ...opts });
    assert.equal(summary.stopReason, "stale");
    assert.ok(restart, "expected a freshness restart");
    assert.equal(restart.fields.busy, true);
    return restart;
  } finally {
    clearTimeout(timer);
    release();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the daemon's restart bound caps come from the loaded policy rows' maxima", async () => {
  const raw = rawPolicy();
  const rows = raw.freshnessRestart;
  const loopCapMs = 4 * HOUR + 30 * MINUTE;
  rows.minLifetimeMs!.max = 5 * HOUR;
  rows.scoreLimit!.value = 18;
  rows.scoreLimit!.max = 42;
  rows.loopOnlyHorizonMs!.value = 4 * HOUR;
  rows.loopOnlyHorizonMs!.max = loopCapMs;
  const policy = validatePolicy(raw);
  const opts: DaemonOpts = freshnessRestartOpts(policy.values.freshnessRestart, policy.bounds);
  assert.deepEqual(opts.freshnessRestartCaps, { minLifetimeMs: 5 * HOUR, scoreLimit: 42, loopOnlyHorizonMs: loopCapMs });
  assert.deepEqual(freshnessRestartLadder(policy.values.freshnessRestart), {
    scoreLimit: policy.values.freshnessRestart.scoreLimit, stalenessHorizonMs: policy.values.freshnessRestart.stalenessHorizonMs,
  });

  const { fields } = await busyDaemonRestart(opts, "loop");
  assert.equal(fields.min_lifetime_ms, 5 * HOUR);
  assert.equal(fields.score_limit, 42);
  assert.equal(fields.staleness_horizon_ms, loopCapMs);
  assert.equal(fields.horizon_ms, loopCapMs);
});

test("a tiny measured waiting cost restarts at the capped hold, not the derived one", async () => {
  const policy = loadPolicy(POLICY_PATH);
  const { elapsedMs, fields } = await busyDaemonRestart(freshnessRestartOpts(policy.values.freshnessRestart, policy.bounds));
  assert.equal(elapsedMs, 6 * HOUR);
  assert.equal(fields.min_lifetime_ms, 6 * HOUR);
  assert.equal(fields.staleness_horizon_ms, 6 * HOUR);
  const evidence = fields.restart_bounds as Record<string, unknown>;
  assert.equal(evidence.source, "measured");
  assert.equal(evidence.sample, 5);
  assert.equal(evidence.waiting_cost_ms, MINUTE);
  assert.equal(evidence.uncapped_min_lifetime_ms, 20 * HOUR);
});

test("a derived restart bound with no loaded row is capped by the default cap, never left uncapped", async () => {
  const raw = rawPolicy();
  delete raw.freshnessRestart.minLifetimeMs;
  delete raw.freshnessRestart.scoreLimit;
  delete raw.freshnessRestart.loopOnlyHorizonMs;
  const policy = validatePolicy(raw);
  const opts: DaemonOpts = freshnessRestartOpts(policy.values.freshnessRestart, policy.bounds);
  assert.deepEqual(opts.freshnessRestartCaps, DEFAULT_RESTART_BOUND_CAPS);
  assert.equal(opts.freshnessLoopOnlyHorizonMs, undefined);

  for (const options of [opts, {}]) {
    const { fields } = await busyDaemonRestart(options, "loop");
    assert.equal(fields.min_lifetime_ms, DEFAULT_RESTART_BOUND_CAPS.minLifetimeMs);
    assert.equal(fields.horizon_ms, DEFAULT_RESTART_BOUND_CAPS.minLifetimeMs);
    assert.equal(fields.score_limit, DEFAULT_RESTART_BOUND_CAPS.scoreLimit);
  }
});
