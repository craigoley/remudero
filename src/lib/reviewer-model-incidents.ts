/**
 * W1-T16314 — the reviewer models refused for code-PR review: each model with an open divergence incident in
 * state/reviewer-health.json that no calibration of that incident has decided in its favour. The refusal is a
 * mechanism, not a model name, and lifts by itself when the incident is removed or such a decision is recorded.
 *
 * A leaf: it reads the state file directly, never through reviewer-health.ts or reviewer-calibration.ts, which both
 * reach sweep.ts (an import cycle for worker.ts and sweep.ts).
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ledgerLineDigests, ledgerRowsFor } from "./ledger-union.js";

/** Why a model is refused. */
export const DIVERGENCE_INCIDENT_REFUSAL = "divergence-incident" as const;

export interface RefusedReviewerModel {
  /** As the incident names it: the review row's routed, else served, else requested model. */
  model: string;
  /** `null` when the incident names no provider, so the model is refused under any. */
  provider: string | null;
  incidentId: string;
}

type OpenIncident = RefusedReviewerModel & { openedAt: string };

/** reviewer-health.ts's REVIEWER_HEALTH_FILENAME and reviewer-calibration.ts's REVIEW_CALIBRATION_RESULT_STEP. */
const HEALTH_FILENAME = "reviewer-health.json";
const CALIBRATION_RESULT_STEP = "review.calibration.result";

/** W1-T16886: the durable store of each archived rotation's calibration result lines (W1-T15628). Bump the version when
 *  the stored form changes. */
const CALIBRATION_LINES = { holder: "reviewer-model-incidents.calibration-results", version: "1" } as const;

/** The open model incidents. A missing file holds none; an unreadable one is logged and holds none. */
function openIncidents(stateDir: string): OpenIncident[] {
  let incidents: unknown;
  try {
    incidents = (JSON.parse(readFileSync(join(stateDir, HEALTH_FILENAME), "utf8")) as { modelIncidents?: unknown } | null)?.modelIncidents;
  } catch (error) {
    // Routing proceeds as with no incident; only a file that exists and cannot be read is worth a line.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "worker.reviewer_model_incidents_unreadable", reason: String((error as Error).message) }));
    }
    return [];
  }
  if (incidents === null || typeof incidents !== "object") return [];
  return Object.values(incidents as Record<string, unknown>).flatMap((entry) => {
    const { id, model, provider, openedAt } = (entry ?? {}) as Record<string, unknown>;
    return typeof id === "string" && typeof model === "string"
      ? [{ incidentId: id, model, provider: typeof provider === "string" ? provider : null, openedAt: String(openedAt) }]
      : [];
  });
}

/** Whether a calibration result row of this incident decided the incident model right more often on the controls. */
function decidesInFavour(row: Record<string, unknown>, incident: OpenIncident): boolean {
  if (row.incident_id !== incident.incidentId || !Array.isArray(row.stopped)) return false;
  // An incident id names its model, so a re-opened incident reuses it: an earlier episode's decision is not this one's.
  if (Date.parse(String(row.ts)) < Date.parse(incident.openedAt)) return false;
  return (row.stopped as Array<Record<string, unknown> | null>).some((stop) => {
    if (stop?.metric !== "control-false-fail" || typeof stop.decision !== "string") return false;
    const better = /^decided: (\S+) is right more often$/.exec(stop.decision)?.[1];
    if (better === undefined) return false;
    return incident.provider === null
      ? better.slice(better.indexOf(":") + 1) === incident.model
      : better === `${incident.provider}:${incident.model}`;
  });
}

/**
 * A plain empty array, never a promise, while no incident is open: the sweep's dispatch walk then yields no more often
 * than it did without this read, so concurrent passes interleave as before. Only an open incident reads the ledger.
 */
export function refusedReviewerModels(stateDir: string): RefusedReviewerModel[] | Promise<RefusedReviewerModel[]> {
  const open = openIncidents(stateDir);
  return open.length === 0 ? [] : undecidedIncidents(stateDir, open);
}

/** The read in flight per state dir and window. Concurrent callers share it; it leaves the map as it settles, so a call
 *  that starts afterwards reads the live ledger anew. */
const calibrationReads = new Map<string, Promise<Array<Record<string, unknown>>>>();

/** The calibration result rows since `since`. Archived rotations are answered from their line digests after their first
 *  read; a missing, damaged or other-version digest streams its rotation. `since` filters rows, never what is stored. */
function calibrationRows(stateDir: string, since: string | undefined): Promise<Array<Record<string, unknown>>> {
  const key = `${resolve(stateDir)}\0${since ?? ""}`;
  const running = calibrationReads.get(key);
  if (running) return running;
  const read = (async () => {
    const rotationLines = ledgerLineDigests(stateDir, { ...CALIBRATION_LINES, steps: [CALIBRATION_RESULT_STEP] });
    const { rows, unread } = await ledgerRowsFor(stateDir, { steps: [CALIBRATION_RESULT_STEP], ...(since ? { since } : {}) },
      { rotationLines });
    // An unread file may hold the deciding row. Until it is read nothing lifts the refusal, and the line says why.
    if (unread.length > 0) console.error(JSON.stringify({ event: "worker.reviewer_model_calibration_unread", unread }));
    return rows;
  })();
  calibrationReads.set(key, read);
  const settle = (): void => { if (calibrationReads.get(key) === read) calibrationReads.delete(key); };
  // Registered before any caller awaits the read, so the entry is gone before a caller resumes.
  read.then(settle, settle);
  return read;
}

/** The open incidents no calibration result row has decided in the model's favour. */
async function undecidedIncidents(stateDir: string, open: OpenIncident[]): Promise<RefusedReviewerModel[]> {
  // No row before the oldest incident can decide one, so older rotations stay closed. An undated incident opens them all.
  const dated = open.every(({ openedAt }) => !Number.isNaN(Date.parse(openedAt)));
  const since = dated ? open.map(({ openedAt }) => openedAt).sort()[0] : undefined;
  const rows = await calibrationRows(stateDir, since);
  return open.filter((incident) => !rows.some((row) => decidesInFavour(row, incident)))
    .map(({ model, provider, incidentId }) => ({ model, provider, incidentId }));
}
