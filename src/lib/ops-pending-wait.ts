export const OPS_CATALOG_HELD_STEP = "dispatch.ops_catalog_held";
export const OPS_CATALOG_HOLD_CLEARED_STEP = "dispatch.ops_catalog_hold_cleared";

/** Pair holds in ledger time order, within the daemon run that recorded them. */
export function opsPendingHoldSpans(lines: readonly string[]): number[] {
  const events: { at: number; runId: string | undefined; held: boolean; pending: boolean }[] = [];
  for (const line of lines) {
    if (!line.includes(OPS_CATALOG_HELD_STEP) && !line.includes(OPS_CATALOG_HOLD_CLEARED_STEP)) continue;
    let row: Record<string, unknown> | null;
    try { row = JSON.parse(line); }
    catch (error) { void error; /* Torn rows cannot supply a duration. */ continue; }
    if (typeof row?.ts !== "string") continue;
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at)) continue;
    const held = row.step === OPS_CATALOG_HELD_STEP;
    if (held || row.step === OPS_CATALOG_HOLD_CLEARED_STEP) {
      events.push({ at, runId: typeof row.run_id === "string" ? row.run_id : undefined,
        held, pending: row.outcome === "source_pending" });
    }
  }

  const pending = new Map<string | undefined, number[]>();
  const spans: number[] = [];
  for (const { at, runId, held, pending: pendingOutcome } of events.sort((a, b) => a.at - b.at)) {
    const starts = pending.get(runId);
    if (held && pendingOutcome) {
      if (starts) starts.push(at);
      else pending.set(runId, [at]);
      continue;
    }
    if (!held && pendingOutcome && starts) {
      for (const start of starts) spans.push(at - start);
    }
    // A different hold replaces any pending episode without completing its measurement.
    pending.delete(runId);
  }
  return spans;
}

export function opsPendingWaitDecision(boundMs: number, heldSinceMs: number, nowMs: number): "wait" | "expired" {
  return Math.max(0, nowMs - heldSinceMs) < boundMs ? "wait" : "expired";
}
