import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { systemClock } from "./clock.js";
import { spoolEscalation, withdrawSpooledEscalation } from "./host-escalation-spool.js";
import { preopenGateHealth } from "./preopen-gate-health.js";
import { redactProofOutput } from "./proofExecutor.js";

type Row = Record<string, unknown>;
export const ISOLATION_PROBE_STEP = "isolation.probe";

/** Reuse the pre-open gate's measured-streak rule. Cached proofs add no observations. */
export function isolationProbeHealth(rows: readonly Row[], now: number) {
  const probes = rows.flatMap(row => {
    const ts = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    return row.cached !== true && typeof row.isolated === "boolean" && ts <= now
      ? [{ row, ts }] : [];
  }).sort((a, b) => a.ts - b.ts);
  const observations = probes.map(({ row }) => ({
    step: "implement.preopen_gate", ts: row.ts, result: row.isolated ? "pass" : "fail",
  }));
  const { state, nonPassStreak, passRate, streakProbability, lastPass } = preopenGateHealth(observations, now);
  const lastPassRow = probes.at(-1 - nonPassStreak)?.row;
  const episode = lastPass === undefined ? undefined : `${lastPass} (${lastPassRow?.run_id ?? "unrecorded run"})`;
  const newest = probes.at(-1)?.row;
  const leadingError = newest?.isolated === false && typeof newest.reason === "string"
    ? newest.reason.split(/\r?\n/, 1)[0] : undefined;
  return { state, nonPassStreak, passRate, streakProbability, lastPass, episode, leadingError };
}

function alertIdentity(episode: string) {
  return { taskId: "HARNESS", summary: `isolation probes are failing since pass ${episode}` };
}

/** Reconcile the alert against durable history. The caller owns the best-effort boundary. */
export function updateIsolationProbeAlert(opts: {
  stateDir: string;
  readRows: () => readonly Row[];
}): void {
  const db = new DatabaseSync(join(opts.stateDir, "isolation-probe-alert.sqlite"), { timeout: 5_000 });
  try {
    // Run processes share one active episode. Read the ledger while holding the same write lock.
    db.exec("BEGIN IMMEDIATE");
    db.exec("CREATE TABLE IF NOT EXISTS active_alert (id INTEGER PRIMARY KEY CHECK (id = 1), episode TEXT NOT NULL)");
    const activeEpisode = db.prepare("SELECT episode FROM active_alert WHERE id = 1").get()?.episode;
    const rows = opts.readRows();
    const health = isolationProbeHealth(rows, systemClock.now());
    const meta = { source: ISOLATION_PROBE_STEP, host: "fleet", clock: systemClock };
    if (typeof activeEpisode === "string" && health.episode !== undefined && health.episode !== activeEpisode) {
      withdrawSpooledEscalation(opts.stateDir, alertIdentity(activeEpisode), "An isolation probe passed. The failure streak ended.", meta);
      db.exec("DELETE FROM active_alert WHERE id = 1");
    }
    if (health.state === "unhealthy" && health.episode !== undefined && health.episode !== activeEpisode) {
      spoolEscalation(opts.stateDir, {
        ...alertIdentity(health.episode), class: "BLOCKED", headDedup: "independent",
        detail: `${health.nonPassStreak} consecutive isolation probe failures. ` +
          `Latest error: ${redactProofOutput(health.leadingError || "no recorded reason")}. ` +
          `Historical pass rate ${health.passRate}, streak probability ${health.streakProbability}.`,
        options: [{ label: "investigate the isolation probe", detail: "inspect the worker error and restore passing probes" }],
        recommendation: "investigate the isolation probe",
        consequence: "failed isolation probes block runs before task work starts",
      }, meta);
      db.prepare("INSERT INTO active_alert (id, episode) VALUES (1, ?)").run(health.episode);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
