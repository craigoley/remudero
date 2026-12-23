/**
 * lib/field-trials-model-trials.ts — W1-T17712: THE MODEL TRIALS PAGE, KEPT CURRENT BY THE DAILY PASS.
 *
 * Every registered trial of one model against another (lib/model-trial.ts) writes one result row a day to core's own
 * ledger. This module turns those rows into the input of the site's own derivation (remudero-site
 * scripts/derive-model-trials.mjs, PORTAL-T98), which hides small counts and decides what is shown.
 *
 * COUNTS ONLY. The shape is modelTrialPublication's: no task, pull request, title or reason enters it. The decision and
 * its interval are the trial's own; nothing here computes one. A trial with no result row yet, or one that names a
 * model whose results may not be published ({@link namesWithheldModel}), is left out.
 */
import { basename } from "node:path";
import { MODEL_TRIAL_RESULT_STEP, modelTrialPublication, type ModelTrial, type ModelTrialPublication } from "./model-trial.js";
import { openLedgerUnion } from "./ledger-union.js";
import { namesWithheldModel } from "./withheld-models.js";

export interface ModelTrialsInput {
  /** The newest result row's instant, never the clock: the same evidence derives the same bytes. */
  asOf: string;
  trials: ModelTrialPublication[];
}

export type ModelTrialsDerivation =
  | { state: "derived"; input: ModelTrialsInput; withheldRows: number }
  | { state: "withheld"; reason: string };

/**
 * The daily result rows one state directory's ledger union holds.
 *
 * W1-T18271: only from a complete read. A skipped file could hold the row that decided a trial, and the page would then
 * say the trial is still collecting. A rotation can move a file while it is read, so an incomplete read is made once
 * more from a fresh listing; a second one throws, the pass withholds the trials, and the site keeps its last file.
 */
export async function readModelTrialRows(stateDir: string, open: typeof openLedgerUnion = openLedgerUnion): Promise<Record<string, unknown>[]> {
  const read = async () => {
    const rows: Record<string, unknown>[] = [], unread: string[] = [];
    const skipped = (path: string) => { unread.push(basename(path)); };
    for await (const row of open(stateDir, { step: [MODEL_TRIAL_RESULT_STEP],
      onUnreadArchive: skipped, onUnreadLive: skipped, onUnreadDirectory: skipped })) rows.push(row);
    return { rows, unread };
  };
  const first = await read();
  const { rows, unread } = first.unread.length === 0 ? first : await read();
  if (unread.length > 0) throw new Error(`ledger read incomplete: ${unread.join(", ")}`);
  return rows;
}

export function deriveModelTrialsInput(rows: readonly Record<string, unknown>[], trials: readonly ModelTrial[],
  withheld: (text: string) => boolean = namesWithheldModel): ModelTrialsDerivation {
  if (trials.length === 0) return { state: "withheld", reason: "no-registered-trial" };
  const published = trials.flatMap((trial) => {
    if (withheld(trial.arms.baseline.modelId) || withheld(trial.arms.candidate.modelId)) return [];
    const instants = rows.filter((row) => row.step === MODEL_TRIAL_RESULT_STEP && row.trial_id === trial.id)
      .map((row) => Date.parse(String(row.ts))).filter(Number.isFinite);
    return instants.length === 0 ? [] : [modelTrialPublication(rows, trial, Math.max(...instants))];
  });
  if (published.length === 0) return { state: "withheld", reason: "no-publishable-trial-has-a-result" };
  const asOf = published.map((trial) => trial.asOf).sort().at(-1)!;
  return { state: "derived", input: { asOf, trials: published }, withheldRows: trials.length - published.length };
}
