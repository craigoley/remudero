import { join } from "node:path";
import { systemClock } from "./clock.js";
import { spoolEscalation, withdrawSpooledEscalation } from "./host-escalation-spool.js";
import { InflightLockError, withInflightLock } from "./inflight-lock.js";
import { retryWhileLockBusy } from "./lock-busy-retry.js";
import { preopenGateHealth } from "./preopen-gate-health.js";
import { redactProofOutput } from "./proofExecutor.js";

type Row = Record<string, unknown>;
const alertStep = "isolation.probe.alert";
const identity = { taskId: "HARNESS", summary: "fleet isolation probes are failing" };
const meta = { source: "isolation.probe", host: "fleet", clock: systemClock };

function timestamp(row: Row): number {
  return typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
}

/** Compute health from measured shell probes, including historical rows with boolean verdicts. */
export function isolationProbeHealth(probeRows: readonly Row[], now: number) {
  const probes = probeRows.filter(row => typeof row.isolated === "boolean" && row.cached !== true && timestamp(row) <= now)
    .sort((a, b) => timestamp(a) - timestamp(b));
  // Adapt the verdict column to the gate's health reader so both use the same window and probability bound.
  const { state, passRate, streakProbability, nonPassStreak: failureStreak, lastPass } = preopenGateHealth(
    probes.map(row => ({ step: "implement.preopen_gate", ts: row.ts, result: row.isolated ? "pass" : "fail" })),
    now,
  );
  const lastPassRunId = probes.findLast(row => row.isolated === true)?.run_id;
  const latest = probes.at(-1);
  const reason = failureStreak > 0 && typeof latest?.reason === "string" ? latest.reason : undefined;
  return { state, passRate, streakProbability, failureStreak, lastPass, lastPassRunId, reason };
}

/** Read the durable observation and serialize the spool transition across run processes. */
export async function updateIsolationProbeAlert(
  stateDir: string,
  readHistory: () => { probes: readonly Row[]; rows: readonly Row[] },
  log: (step: typeof alertStep, fields: Row) => void,
): Promise<void> {
  await retryWhileLockBusy(
    () => withInflightLock(join(stateDir, "isolation-probe-health"), "alert", () => {
      const { probes, rows } = readHistory();
      const health = isolationProbeHealth(probes, systemClock.now());
      const prior = rows.filter(row => row.step === alertStep && (row.action === "raised" || row.action === "cleared"))
        .sort((a, b) => timestamp(a) - timestamp(b)).at(-1);
      const sameEpisode = prior?.last_pass === health.lastPass && prior?.last_pass_run_id === health.lastPassRunId;
      let raised = prior?.action === "raised";
      const episode = { last_pass: health.lastPass, last_pass_run_id: health.lastPassRunId };
      if (raised && health.lastPass !== undefined && !sameEpisode) {
        withdrawSpooledEscalation(stateDir, identity, "An isolation probe passed and cleared the alert.", meta);
        log(alertStep, { ...episode, action: "cleared" });
        raised = false;
      }
      if (raised || health.state !== "unhealthy") return;

      const leadingError = redactProofOutput(health.reason ?? "").split("\n", 1)[0] || "no recorded reason";
      spoolEscalation(stateDir, {
        ...identity,
        class: "BLOCKED",
        headDedup: "independent",
        detail: `${health.failureStreak} consecutive isolation probes failed. Latest reason: ${leadingError}\n` +
          `Historical pass rate: ${health.passRate}. Streak probability: ${health.streakProbability}.`,
        options: [
          { label: "repair isolation probe execution", detail: "Investigate the reported probe error on the host." },
          { label: "wait for recovery", detail: "The next passing probe clears this alert." },
        ],
        recommendation: "repair isolation probe execution",
        consequence: "Runs with unproven or broken shell isolation remain blocked.",
      }, meta);
      log(alertStep, { ...episode, action: "raised", failure_streak: health.failureStreak,
        streak_probability: health.streakProbability });
    }, { run_id: "isolation-probe-alert" }),
    error => error instanceof InflightLockError,
    { waitsMs: [25, 100, 250, 500, 1000] },
  );
}
