import { dirname } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import type { Config } from "./config.js";
import { spoolEscalation, withdrawSpooledEscalation } from "./host-escalation-spool.js";
import { ledgerPathFor } from "./ledger-path.js";

const DAY_MS = 86_400_000;

/** The two results of the probe's evidence (containment.ts), spelled here because that module imports this one. */
type ReadState = "readable" | "denied" | "absent" | "unobserved";
interface ReadStates { tokenReadState?: ReadState; operatorHomeReadState?: ReadState }

/** `raise` when either result failed, `clear` only when both were observed to hold; anything else decides nothing. */
export function containmentAlertAction(e: ReadStates): "raise" | "clear" | "none" {
  const states = [e.tokenReadState, e.operatorHomeReadState];
  if (states.includes("readable")) return "raise";
  return states.every((state) => state === "denied" || state === "absent") ? "clear" : "none";
}

/** The Monday (UTC) of `now`'s week. 1970-01-01 was a Thursday, so Mondays fall on day 4 of each seven. */
function weekOf(now: number): string {
  const day = Math.floor(now / DAY_MS);
  return fixedClock((day - ((day + 3) % 7)) * DAY_MS).iso().slice(0, 10);
}

/**
 * One incident per instance and provider while a worker safety check fails, closed by that provider's own next good result.
 * It reports and refuses nothing. The spool drops a repeat of the same text, so the text changes once a week: a failure whose
 * issue was closed without a repair is raised again. TRAP: an instance with no private route files in its own repository,
 * which can be public, so the text names the row to read and never what failed.
 */
export function updateContainmentAlert(
  config: Config,
  evidence: ReadStates,
  provider: string | undefined,
  clock: Clock = systemClock,
): void {
  const action = containmentAlertAction(evidence);
  if (action === "none") return;
  const stateDir = dirname(ledgerPathFor(config));
  const subject = `${process.env.RMD_INSTANCE_NAME ?? "core"}, ${provider ?? "unnamed provider"}`;
  const identity = { taskId: "HARNESS", summary: `a worker safety check is failing (${subject})` };
  const meta = { source: "containment.probe", host: "fleet", clock };
  if (action === "clear") {
    withdrawSpooledEscalation(stateDir, identity, "The same check passed again on this instance and provider.", meta);
    return;
  }
  spoolEscalation(stateDir, {
    ...identity,
    class: "BLOCKED",
    headDedup: "independent",
    detail: `The worker safety check reported a failed result for ${subject}, in the week of ${weekOf(clock.now())}. ` +
      "The newest containment.probe row in this instance's ledger says which one.",
    options: [
      { label: "repair the worker safety check", detail: "Open that row on the host and repair what it names." },
      { label: "wait for the next check", detail: "The next good result closes this incident." },
    ],
    recommendation: "repair the worker safety check",
    consequence: "Builds continue while this result fails; the incident returns each week until it passes.",
  }, meta);
}
