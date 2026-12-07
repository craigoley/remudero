/**
 * W1-T16314 — the reviewer models refused for code-PR review: each model with an open divergence incident in
 * state/reviewer-health.json that no calibration of that incident has decided in its favour. The refusal is a
 * mechanism, not a model name, and lifts by itself when the incident is removed or such a decision is recorded.
 *
 * A leaf: it reads the state file directly, never through reviewer-health.ts or reviewer-calibration.ts, which both
 * reach sweep.ts (an import cycle for worker.ts and sweep.ts).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ledgerRowsFor } from "./ledger-union.js";

/** Why a model is refused. */
export const DIVERGENCE_INCIDENT_REFUSAL = "divergence-incident" as const;

export interface RefusedReviewerModel {
  /** As the incident names it: the review row's routed, else served, else requested model. */
  model: string;
  /** `null` when the incident names no provider, so the model is refused under any. */
  provider: string | null;
  incidentId: string;
}

type OpenIncident = RefusedReviewerModel & { openedAtMs: number };

/** reviewer-health.ts's REVIEWER_HEALTH_FILENAME and reviewer-calibration.ts's REVIEW_CALIBRATION_RESULT_STEP. */
const HEALTH_FILENAME = "reviewer-health.json";
const CALIBRATION_RESULT_STEP = "review.calibration.result";

/** The open model incidents. A missing file holds none; an unreadable one is logged and holds none. */
async function openIncidents(stateDir: string): Promise<OpenIncident[]> {
  let incidents: unknown;
  try {
    incidents = (JSON.parse(await readFile(join(stateDir, HEALTH_FILENAME), "utf8")) as { modelIncidents?: unknown } | null)?.modelIncidents;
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
      ? [{ incidentId: id, model, provider: typeof provider === "string" ? provider : null, openedAtMs: Date.parse(String(openedAt)) }]
      : [];
  });
}

/** Whether a calibration result row of this incident decided the incident model right more often on the controls. */
function decidesInFavour(row: Record<string, unknown>, incident: OpenIncident): boolean {
  if (row.incident_id !== incident.incidentId || !Array.isArray(row.stopped)) return false;
  // An incident id names its model, so a re-opened incident reuses it: an earlier episode's decision is not this one's.
  if (Date.parse(String(row.ts)) < incident.openedAtMs) return false;
  return (row.stopped as Array<Record<string, unknown> | null>).some((stop) => {
    if (stop?.metric !== "control-false-fail" || typeof stop.decision !== "string") return false;
    const better = /^decided: (\S+) is right more often$/.exec(stop.decision)?.[1];
    if (better === undefined) return false;
    return incident.provider === null
      ? better.slice(better.indexOf(":") + 1) === incident.model
      : better === `${incident.provider}:${incident.model}`;
  });
}

export async function refusedReviewerModels(stateDir: string): Promise<RefusedReviewerModel[]> {
  const open = await openIncidents(stateDir);
  if (open.length === 0) return [];
  const { rows, unread } = await ledgerRowsFor(stateDir, { steps: [CALIBRATION_RESULT_STEP] });
  // An unread file may hold the deciding row. Until it is read nothing lifts the refusal, and the line says why.
  if (unread.length > 0) console.error(JSON.stringify({ event: "worker.reviewer_model_calibration_unread", unread }));
  return open.filter((incident) => !rows.some((row) => decidesInFavour(row, incident)))
    .map(({ model, provider, incidentId }) => ({ model, provider, incidentId }));
}
