/**
 * W1-T15792 — A PROOF CHECK WAITS FOR HOST MEMORY BEFORE IT OPENS ITS RESERVATION. Both check-proof entries (the
 * check-proof child and the `rmd check-proof` verb) ask the shared validation admission first, so under an enforced
 * class mode a proof check waits out a shortfall in the admission loop's own back-off, with no limit added here, and
 * runs on the reservation that admission opened. Operator ruling 2026-11-30 14:31Z: "Yes, shadow 24 h then enforce".
 *
 * NEVER HOSTAGE: in any other mode, and on every not-started outcome (the loop has already ledgered why), the proof check
 * runs on today's path: withSyncChildReservation plus the W1-T15396 shadow verdict. Memory never refuses a proof check.
 */
import { loadConfig } from "./config.js";
import { awaitValidationMemoryAdmission, type ValidationAdmissionOutcome } from "./host-memory-admission.js";
import { withSyncChildReservation, type LearnedReservation } from "./host-memory-learning.js";
import { recordValidationShadow } from "./validation-memory-shadow.js";

/** Today's path: reserve for this process, record the shadow verdict once the reservation is open, run. */
function reserveThenRun(run: () => number): number {
  return withSyncChildReservation("check-proof", run, {
    bindSelf: true, onOpened: (reservation) => recordValidationShadow("check-proof", reservation),
  });
}

/** The admission a proof check asks: the shared validation entry, against the loaded config's state root. */
function admitCheckProof(): Promise<ValidationAdmissionOutcome> {
  return awaitValidationMemoryAdmission({ workerClass: "check-proof", root: () => loadConfig().root });
}

/** Run one proof check once host memory admits it (see the module doc). Resolves to the proof check's exit code. */
export async function runCheckProofAdmitted(
  run: () => number,
  admit: () => Promise<ValidationAdmissionOutcome> = admitCheckProof,
  fallback: (run: () => number) => number = reserveThenRun,
): Promise<number> {
  const outcome = await admit();
  if (outcome.kind !== "ready") return fallback(run);
  const reservation: LearnedReservation = outcome.reservation;
  reservation.bindRoot(process.pid);
  try {
    return run();
  } finally {
    reservation.releaseOccupancy();
  }
}
