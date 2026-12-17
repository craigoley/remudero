// src/lib/ledger-evidence.ts — a task that names ledger steps gets a read-only extract of those rows.
//
// A worker cannot read the instance state directory (it also holds service tokens), so a recon task whose report
// rests on ledger rows used to write "unmeasured", fail review, and park on a needs-operator-input refusal. A task
// record's `ledger_evidence:` names the exact steps and a trailing window; before the worker starts, the daemon
// reads those rows from the ledger union and writes them into the worker's checkout, beside a coverage summary.
// The state directory stays closed to the worker: only the named rows cross.

import { closeSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { fixedClock } from "./clock.js";
import { readLedgerKeyManifest } from "./ledger-key-manifest.js";
import { ledgerRotationEntries, openLedgerUnion, type OpenLedgerUnionOptions } from "./ledger-union.js";
import type { LedgerEvidenceSpec } from "./plan.js";
import { citation } from "./provenance.js";
import { excludeNodeModulesFromGit } from "./worker.js";

/** The checkout-relative directory the extract is written to. Kept out of git by the common dir's `info/exclude`. */
export const LEDGER_EVIDENCE_DIR = ".rmd-evidence";
const DAY_MS = 24 * 60 * 60 * 1000;
/** How much text waits in memory before it is written to the extract. */
const CHUNK_CHARS = 1024 * 1024;

/** What one staging wrote, and how much of the corpus it saw: the coverage a report needs before it trusts a count. */
export interface StagedLedgerEvidence {
  readonly rowsPath: string;
  readonly summaryPath: string;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly steps: readonly string[];
  readonly stepPattern: string | null;
  readonly runIds: readonly string[];
  readonly rows: number;
  readonly byStep: Readonly<Record<string, number>>;
  readonly sourcesRead: { readonly live: number; readonly plain: number; readonly gzip: number };
  readonly unreadArchives: readonly string[];
  readonly newestTs: string | null;
}

export interface StageLedgerEvidenceArgs {
  readonly stateDir: string;
  readonly worktreePath: string;
  readonly taskId: string;
  readonly spec: LedgerEvidenceSpec;
  readonly nowMs: number;
  /** The union reader; injectable so a test can count what was asked for. */
  readonly open?: (stateDir: string, opts: OpenLedgerUnionOptions) => AsyncIterable<Record<string, unknown>>;
}

/** Read the named steps over the trailing window and write `<checkout>/.rmd-evidence/<task>.ledger.ndjson` plus its
 *  summary. Rows reach the disk as they are read (W1-T17184), so a wide window does not ride on the heap. A read failure throws: the caller records it and dispatches without the extract, never with a partial one
 *  presented as whole. */
export async function stageLedgerEvidence(args: StageLedgerEvidenceArgs): Promise<StagedLedgerEvidence> {
  const windowEndMs = args.nowMs;
  const windowStart = fixedClock(windowEndMs - args.spec.window_days * DAY_MS).iso();
  const windowEnd = fixedClock(windowEndMs).iso();
  const sourcesRead = { live: 0, plain: 0, gzip: 0 };
  const unreadArchives: string[] = [];
  const byStep: Record<string, number> = {};
  let count = 0;
  let newestTs: string | null = null;
  const open = args.open ?? openLedgerUnion;
  const pattern = args.spec.step_pattern === undefined ? undefined : new RegExp(args.spec.step_pattern);
  const runIds = new Set(args.spec.run_ids ?? []);
  const exactSteps = new Set(args.spec.steps);
  const stepSelected = (row: Record<string, unknown>): boolean =>
    pattern === undefined ? exactSteps.size === 0 || exactSteps.has(String(row.step))
      : exactSteps.has(String(row.step)) || pattern.test(String(row.step));
  const runSelected = (row: Record<string, unknown>): boolean =>
    runIds.size === 0 || Object.values(row).some((value) => typeof value === "string" && [...runIds].some((id) => value.includes(id)));
  const exactDedupe = args.open === undefined
    ? { createLedgerExactDedupe: (await import("./ledger-exact-dedupe.js")).createLedgerExactDedupe, scratchDir: args.worktreePath }
    : undefined;
  const rows = open(args.stateDir, {
    since: windowStart,
    // The default union reader keeps every accepted raw line in a Set. A staged extract can span the full
    // ledger, so keep exact replay identity in its temporary SQLite index instead of pinning that history on heap.
    ...(exactDedupe === undefined ? {} : { exactDedupe }),
    ...(pattern === undefined && exactSteps.size > 0 ? { step: args.spec.steps } : {}),
    where: (row) => typeof row.ts === "string" && Date.parse(row.ts) < windowEndMs && stepSelected(row) && runSelected(row),
    onSourceRead: ({ form }) => { sourcesRead[form]++; },
    onUnreadArchive: (path) => { unreadArchives.push(path); },
  });
  const dir = join(args.worktreePath, LEDGER_EVIDENCE_DIR);
  mkdirSync(dir, { recursive: true });
  const rowsPath = join(dir, `${args.taskId}.ledger.ndjson`);
  const summaryPath = join(dir, `${args.taskId}.summary.json`);
  const fd = openSync(rowsPath, "w");
  let whole = false;
  try {
    let chunk = "";
    for await (const row of rows) {
      const step = String(row.step);
      byStep[step] = (byStep[step] ?? 0) + 1;
      if (typeof row.ts === "string" && (newestTs === null || row.ts > newestTs)) newestTs = row.ts;
      chunk += `${JSON.stringify(row)}\n`;
      count++;
      if (chunk.length >= CHUNK_CHARS) { writeFileSync(fd, chunk); chunk = ""; }
    }
    writeFileSync(fd, chunk);
    whole = true;
  } finally {
    closeSync(fd);
    if (!whole) rmSync(rowsPath, { force: true });
  }
  const staged: StagedLedgerEvidence = {
    rowsPath, summaryPath, windowStart, windowEnd, steps: [...args.spec.steps], stepPattern: args.spec.step_pattern ?? null,
    runIds: [...runIds], rows: count, byStep, sourcesRead,
    unreadArchives, newestTs,
  };
  writeFileSync(summaryPath, `${JSON.stringify({ ...staged, rowsPath: undefined, summaryPath: undefined }, null, 1)}\n`);
  return staged;
}

/** Every step name the rotated archives hold, from the key manifest each one already has (W1-T17184). An archive that
 *  cannot be read is left out, since a step of any age is in many; when none can be read the caller is told. */
export async function recordedLedgerSteps(stateDir: string): Promise<ReadonlySet<string>> {
  const steps = new Set<string>();
  for (const entry of ledgerRotationEntries(readdirSync(stateDir), stateDir)) {
    const read = await readLedgerKeyManifest(stateDir, entry);
    if (read.kind !== "unbuildable") for (const step of read.manifest.steps) steps.add(step);
    await turn(); // Hundreds of manifests are parsed, so the daemon's loop gets a turn after each.
  }
  if (steps.size === 0) throw new Error("no ledger archive could be read");
  return steps;
}

/** The prompt block naming the extract. A worker reads the file with its own tools; the block carries only coverage. */
export function renderLedgerEvidenceBlock(staged: StagedLedgerEvidence, taskId: string): string {
  const cite = citation(`plan#${taskId}`);
  const named = [...new Set([...staged.steps, ...Object.keys(staged.byStep).sort()])];
  const steps = named.length === 0 ? "none" : named.map((step) => `${step}=${staged.byStep[step] ?? 0}`).join(", ");
  const selector = [
    staged.steps.length > 0 ? `steps ${staged.steps.join(", ")}` : "",
    staged.stepPattern === null ? "" : `steps matching /${staged.stepPattern}/`,
    staged.runIds.length > 0 ? `rows naming run ${staged.runIds.join(", ")}` : "",
  ].filter(Boolean).join("; ");
  const read = `${staged.sourcesRead.live} live, ${staged.sourcesRead.plain} plain, ${staged.sourcesRead.gzip} gzip`;
  return [
    `- LEDGER EVIDENCE for ${taskId}: the daemon extracted ${staged.rows} host ledger rows this task selects (${selector}), ` +
      `window ${staged.windowStart} (inclusive) to ${staged.windowEnd} (exclusive), into ` +
      `${LEDGER_EVIDENCE_DIR}/${taskId}.ledger.ndjson (one JSON row per line) with coverage in ` +
      `${LEDGER_EVIDENCE_DIR}/${taskId}.summary.json. Measure from these rows; never commit them. ${cite}`,
    `- Rows per step: ${steps}. Sources read: ${read}. Unread archives: ${staged.unreadArchives.length}. ` +
      `Newest row: ${staged.newestTs ?? "none"}. A step with 0 rows was read and is absent in the window, not unmeasured. ${cite}`,
  ].join("\n");
}

/** The block for a task that named ledger evidence the daemon could not read: the worker reports it unmeasured. */
export function renderLedgerEvidenceUnavailable(taskId: string, reason: string): string {
  return `- LEDGER EVIDENCE for ${taskId}: the daemon could not extract the ledger rows this task names (${reason.replace(/\s+/g, " ")}). ` +
    `Report every figure that depends on them as unmeasured, with this reason. ${citation(`plan#${taskId}`)}`;
}

/** The prompt block for a task's `ledger_evidence:`, "" for a task that names none. Every outcome writes one
 *  `ledger_evidence.staged` or `ledger_evidence.unavailable` row, so a report's coverage is readable afterwards. The
 *  extract directory is added to the common dir's `info/exclude` first, so the scope guard never sees it as an edit. */
export async function prepareLedgerEvidenceBlock(
  task: { id: string; ledger_evidence?: LedgerEvidenceSpec },
  context: { stateDir: string; worktreePath: string; nowMs: number; open?: StageLedgerEvidenceArgs["open"] },
  log: (step: string, fields: Record<string, unknown>) => void,
): Promise<string> {
  const spec = task.ledger_evidence;
  if (spec === undefined) return "";
  if (excludeNodeModulesFromGit(context.worktreePath, {}, `/${LEDGER_EVIDENCE_DIR}/`) === "failed") {
    log("ledger_evidence.unavailable", { steps: spec.steps, window_days: spec.window_days, reason: "git exclude not written" });
    return renderLedgerEvidenceUnavailable(task.id, "the extract could not be kept out of git");
  }
  try {
    const staged = await stageLedgerEvidence({ ...context, taskId: task.id, spec });
    log("ledger_evidence.staged", {
      steps: staged.steps, step_pattern: staged.stepPattern, run_ids: staged.runIds, window_start: staged.windowStart, window_end: staged.windowEnd, rows: staged.rows,
      by_step: staged.byStep, sources_read: staged.sourcesRead, unread_archives: staged.unreadArchives.length, newest_ts: staged.newestTs,
    });
    return renderLedgerEvidenceBlock(staged, task.id);
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    log("ledger_evidence.unavailable", { steps: spec.steps, window_days: spec.window_days, reason });
    return renderLedgerEvidenceUnavailable(task.id, reason);
  }
}
