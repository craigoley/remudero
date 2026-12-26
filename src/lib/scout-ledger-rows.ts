/**
 * lib/scout-ledger-rows.ts — the scout garden and the machine-filing judge read each archived ledger file once.
 *
 * An archive is written once, yet each pass of the two gardens unpacked and parsed the archives of a whole week, some
 * reads every archive there is, to keep a few rows. OBSERVED 2026-12-25/26 over 27 h: 2,616 CPU seconds in 8 passes of the
 * judge and 1,909 in 7 of the scout. The rows a read keeps now stay beside the ledger ({@link ledgerRotationDigests}), so a
 * later pass opens only the archives cut since. The live file is read each time, as before.
 *
 * INVARIANT unread-archive-refuses: an archive that has no kept rows and cannot be read still refuses the whole read.
 */
import { bootLedgerDigests } from "./boot-ledger-digests.js";
import { ledgerRotationDigests, type LedgerRotationHook, type LedgerUnionRecordRead, type readLedgerUnionRecordsSync } from "./ledger-union.js";
import { TASK_ACTIVITY_STEPS } from "./mechanical-rulings.js";

type Row = Record<string, unknown>;
type Read = Pick<LedgerUnionRecordRead, "ok" | "rows" | "unread">;

/** A raw-line prefilter for the ledger read, so only failure-shaped rows are ever parsed. */
export const FAILURE_ROW = /"step":"(?:inbox\.draft_(?:escalation_)?error|[^"]*(?:failed|refused|unavailable|escalated|unhealthy|over_(?:target|budget|limit|ceiling|bound|cap))[^"]*)"|"target_[a-z0-9_]+":/;

/** True when {@link FAILURE_ROW} keeps every row of the step, whatever else the row holds. */
const alwaysFailureRow = (step: string): boolean => FAILURE_ROW.test(`"step":${JSON.stringify(step)}`);

/** Bump when what {@link failureRowDigests} keeps changes; a changed pattern already makes its own version. */
const FAILURE_ROWS_VERSION = "1";
const failureRowDigests = (stateDir: string): LedgerRotationHook => ledgerRotationDigests(stateDir, (rows) => rows,
  { holder: "scout.failure-rows", reducerVersion: `${FAILURE_ROWS_VERSION}:${FAILURE_ROW.source}`, rawPattern: FAILURE_ROW }).rotationRecords;

/** The archived rows of `steps`: steps named like a failure share one kept set, and each other step has its own, so a
 *  newly filed step never makes the archives of the others be read again. */
function stepRowDigests(stateDir: string, steps: readonly string[]): LedgerRotationHook {
  const failures = new Set(steps.filter(alwaysFailureRow));
  const failureRows = failures.size === 0 ? undefined : failureRowDigests(stateDir);
  const others = steps.filter((step) => !failures.has(step)).map((step) => bootLedgerDigests(stateDir, `scout.step.${step}`, [step]));
  return (entry, parse) => {
    const kept = failureRows?.(entry, parse);
    const reads = others.map((digest) => digest(entry, parse));
    // The failure set looks only at failure rows, so it can miss a torn line that a step's own set counts.
    const { torn, tornLines } = reads[0] ?? kept!;
    return { rows: [...(kept?.rows ?? []).filter((row) => failures.has(row.step as string)), ...reads.flatMap((read) => read.rows)], torn, tornLines };
  };
}

/** The rows since `sinceTs` of the given steps, or without steps every row {@link FAILURE_ROW} lets through. */
export function readScoutLedgerRows(reader: typeof readLedgerUnionRecordsSync, stateDir: string, sinceTs: string, steps?: readonly string[]): Read {
  return reader(stateDir, steps === undefined
    ? { sinceTs, pattern: FAILURE_ROW, refuseIncomplete: true, rotationRecords: failureRowDigests(stateDir) }
    : { sinceTs, step: steps, refuseIncomplete: true, ...(steps.length === 0 ? {} : { rotationRecords: stepRowDigests(stateDir, steps) }) });
}

/** The claim, start, verdict and pull-request rows of `ids` across the whole ledger. */
export function readTaskActivityRows(reader: typeof readLedgerUnionRecordsSync, stateDir: string, ids: ReadonlySet<string>): Read {
  return reader(stateDir, { step: [...TASK_ACTIVITY_STEPS], refuseIncomplete: true, where: (row: Row) => typeof row.task_id === "string" && ids.has(row.task_id),
    rotationRecords: bootLedgerDigests(stateDir, "machine-judge.activity", TASK_ACTIVITY_STEPS) });
}
