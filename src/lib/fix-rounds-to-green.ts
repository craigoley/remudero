/** Count completed, accounted worker rounds through the green round, deduping replayed rows. */
export function fixLearningsRoundsToGreen(rows: readonly Record<string, unknown>[], taskId: string): number {
  const dispatched = new Set<string>();
  const done = new Set<string>();
  for (const row of rows) {
    if (row.task_id !== taskId || typeof row.round_id !== "string") continue;
    if ((row.step === "fix.dispatch" && row.kind !== "proof_amendment") || row.step === "fix.retrigger") dispatched.add(row.round_id);
    if (row.step === "fix.done") done.add(row.round_id);
  }
  return [...dispatched].filter(id => done.has(id)).length;
}
