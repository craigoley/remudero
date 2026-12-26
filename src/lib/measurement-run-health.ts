/**
 * lib/measurement-run-health.ts (W1-T19132) — whether the fleet's measurement run still finishes.
 *
 * The run (measurement-cadence.ts) starts a few times a day in a child process. When it died, only a ledger row said so
 * and nothing read that row: from 2026-12-25 09:29Z every run was lost for a day while the digest went on printing the
 * last result. The run's state file now carries this history from run to run, because a daemon restart can lose any
 * ledger row about a run but not that file. The gardener overseer reads it and holds one finding while runs are lost.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Escalation } from "./escalate.js";

/** Why a run ended without a result. A container change is no fault of the run, so it is named apart from a crash. */
export type UnfinishedRunCause = "container_change" | "crash" | "error";

export interface UnfinishedRun {
  runId: string;
  startedAt: string;
  cause: UnfinishedRunCause;
  detail: string;
}

/** The runs lost since the last one that finished: how many, why, and the first and the newest of them. */
export interface UnfinishedRuns {
  runs: number;
  causes: Partial<Record<UnfinishedRunCause, number>>;
  since: string;
  newest: UnfinishedRun;
}

export interface MeasurementRunHistory {
  lastFinishedAt?: string;
  unfinished?: UnfinishedRuns;
  /** When the run now under way started. With no run before it on record, the wait for a finished run counts from here. */
  runningSince?: string;
}

/** What this file reads of the run's state file (measurement-cadence.ts writes it). */
export interface MeasurementRunState {
  runId: string;
  startedAt: string;
  status: "running" | "done" | "failed" | "discarded";
  finishedAt?: string;
  phase?: { at: string };
  error?: string;
  history?: MeasurementRunHistory;
}

export interface MeasurementRunReading extends MeasurementRunHistory {
  /** `policy.measurementCadence`: a cadence switched off owes no run. */
  enabled: boolean;
  minIntervalMinutes: number;
}

const UNFINISHED_RUNS_LIMIT = 2;
/**
 * How many of the cadence's own intervals may pass with no finished run. MEASURED 2026-12-18..25 (interval 6 h): 15 gaps
 * between the starts of finished runs; 14 are 6.0 to 14.5 h and the other, 43.7 h, is a real loss nobody saw. Three
 * intervals (18 h) lie above every healthy gap and catch what two lost runs cannot: a run that hangs or never starts.
 */
const OVERDUE_INTERVALS = 3;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DETAIL_LIMIT = 400;

/** The line of a dead child's stderr that names the death, else its last line. */
export function deathLine(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return (lines.find((line) => /FATAL ERROR|\w*Error\b.*:/.test(line)) ?? lines.at(-1) ?? "").slice(0, DETAIL_LIMIT);
}

export function withUnfinishedRun(history: MeasurementRunHistory, run: UnfinishedRun): MeasurementRunHistory {
  const before = history.unfinished;
  const causes = { ...before?.causes, [run.cause]: (before?.causes[run.cause] ?? 0) + 1 };
  return { ...history, unfinished: { runs: (before?.runs ?? 0) + 1, causes, since: before?.since ?? run.startedAt, newest: run } };
}

/** Which runs finished and which were lost, up to and including the one `state` describes. */
export function measurementRunHistory(state: MeasurementRunState): MeasurementRunHistory {
  if (state.status === "done") return { lastFinishedAt: state.finishedAt ?? state.phase?.at ?? state.startedAt };
  const history = state.history ?? {};
  if (state.status === "running") return { ...history, runningSince: state.startedAt };
  if (state.status === "discarded" && state.history !== undefined) return history;
  const detail = deathLine(state.error ?? "no error recorded");
  return withUnfinishedRun(history, { runId: state.runId, startedAt: state.startedAt, cause: state.status === "failed" ? "error" : "crash", detail });
}

/** That history from the run's state file; `undefined` when there is no file or it cannot be read. */
export function readMeasurementRunHistory(stateDir: string): MeasurementRunHistory | undefined {
  try {
    const state = JSON.parse(readFileSync(join(stateDir, "measurement-cadence-child.json"), "utf8")) as MeasurementRunState | null;
    return typeof state?.runId === "string" && typeof state.startedAt === "string" ? measurementRunHistory(state) : undefined;
  } catch {
    return undefined; // no reading, so no finding opens or closes on it; the next start of a run writes the file anew
  }
}

export interface MeasurementRunFault {
  runs: number;
  summary: string;
  detail: string;
}

const CAUSE_TEXT: Record<UnfinishedRunCause, string> = {
  container_change: "stopped by a container change", crash: "crashed", error: "ended with an error",
};

/** The fault of a reading, or `undefined` while runs finish as they should. Pure. */
export function measurementRunFault(reading: MeasurementRunReading, nowMs: number): MeasurementRunFault | undefined {
  if (!reading.enabled) return undefined;
  const { unfinished, lastFinishedAt } = reading;
  const runs = unfinished?.runs ?? 0;
  const waitingSince = lastFinishedAt ?? unfinished?.since ?? reading.runningSince;
  const quietMs = waitingSince === undefined ? 0 : nowMs - Date.parse(waitingSince);
  const overdueMs = OVERDUE_INTERVALS * reading.minIntervalMinutes * MINUTE_MS;
  if (runs < UNFINISHED_RUNS_LIMIT && !(quietMs > overdueMs)) return undefined;
  const last = lastFinishedAt === undefined ? `No finished run is on record. The first on record started at ${waitingSince ?? "an unknown time"}.` : `The last run that finished ended at ${lastFinishedAt}.`;
  const causes = Object.entries(unfinished?.causes ?? {}).map(([cause, n]) => `${n} ${CAUSE_TEXT[cause as UnfinishedRunCause]}`).join(", ");
  const newest = unfinished?.newest;
  return {
    runs,
    summary: runs >= UNFINISHED_RUNS_LIMIT ? "the fleet's measurement runs end without a result"
      : `no measurement run has finished for more than ${overdueMs / HOUR_MS} hours`,
    detail: [
      last,
      ...(newest ? [`Runs lost since then: ${runs} (${causes}), the first started at ${unfinished!.since}.`,
        `Newest: \`${newest.runId}\`, ${CAUSE_TEXT[newest.cause]}: ${newest.detail}`] : ["No run is recorded as lost, so a run hangs or none starts."]),
      "Until a run finishes, its reports, the digest's knowledge line and the checks that follow them keep their old values. " +
        "`state/measurement-cadence-child.json` holds this history. The finding closes when a run finishes.",
    ].join("\n\n"),
  };
}

export const MEASUREMENT_RUN_TASK_ID = "measurement-run-unfinished";

export function measurementRunEscalation(fault: MeasurementRunFault): Escalation {
  return {
    class: "BLOCKED",
    taskId: MEASUREMENT_RUN_TASK_ID,
    summary: fault.summary,
    detail: fault.detail,
    options: [
      { label: "fix-run", detail: "repair what the newest lost run names; the next finished run closes this" },
      { label: "switch-off", detail: "set `measurementCadence.enabled` to false in plan/policy.yaml to stop the runs" },
    ],
    recommendation: "fix-run",
    headDedup: "independent",
  };
}
