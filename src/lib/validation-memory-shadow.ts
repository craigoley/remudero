/**
 * W1-T15396: the shadow memory verdict for a proof check or a push gate. Both already hold a learned reservation (so the
 * memory they use is charged to every other start), but neither has ever waited, and the ledger had no row saying whether
 * one would have had to. This records the same `memory_budget.shadow` row a build start records, at the moment the
 * reservation opens, so 24 h of rows can show how often enforcing would make a proof check or a push gate wait.
 * Operator ruling 2026-11-30 14:31Z: "Yes, shadow 24 h then enforce".
 *
 * SHADOW ONLY: the verdict is never read, nothing waits, and every failure is swallowed — a proof check or a push gate
 * starts identically whatever this does.
 */
import { loadConfig } from "./config.js";
import type { LearnedReservation } from "./host-memory-learning.js";
import { recordShadowMemoryVerdict, SHADOW_STEP, type ShadowMemoryPorts } from "./host-memory-shadow.js";
import { appendLedger } from "./ledger.js";

export type ValidationShadowClass = "check-proof" | "push-gate";

/** Record the counterfactual verdict for one validation start whose reservation just opened. NEVER throws. */
export function recordValidationShadow(
  workerClass: ValidationShadowClass,
  reservation: Pick<LearnedReservation, "id" | "estimateMib" | "estimateSource"> | undefined,
  // The recorder's own seam, reused. Its row sink defaults to an append to the ledger, the sink `rmd`'s own entry
  // installs: a check-proof CHILD never runs that entry, so without this default its rows would be dropped as no-sink.
  ports: Partial<ShadowMemoryPorts> = {},
  // The state root whose ledger takes the row: the loaded config's, as a build start uses.
  root: () => string = () => loadConfig().root,
): void {
  if (reservation === undefined) return;
  try {
    const write = ports.write ?? ((path, row) => appendLedger(path, row));
    recordShadowMemoryVerdict({
      workerClass,
      ...(reservation.id === undefined ? {} : { reservationId: reservation.id }),
      estimateMib: reservation.estimateMib,
      estimateSource: reservation.estimateSource,
      root: root(),
      // The verdict row only: no deferral count and no capacity decision, which the sweep would drain into an escalation.
      evidenceOnly: true,
    }, {
      ...ports,
      // Validation starts contribute only the per-start verdict. The general recorder also emits summaries,
      // diagnostics, deferral and capacity rows through this sink; none belong to this shadow-only observer.
      write: (path, row) => { if (row.step === SHADOW_STEP) write(path, row); },
      // The general recorder maintains calibration and container-pressure stores as side effects. Validation
      // shadowing is evidence-only, so those persistence ports are deliberately inert here.
      publishCalibration: () => {},
      writeFile: () => {},
    });
  } catch { /* Shadow evidence never stops a proof check or a push: a missed row is only a missed sample. */ }
}
