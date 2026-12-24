import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type Clock, systemClock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";

/**
 * W1-T18382 — WHICH SUITES READ THE FILES A RETRO CHANGES, LEARNED FROM RUNNING THEM.
 *
 * The retro's pre-publish check picks its suites by a text match on their source. MEASURED 2026-12-23: of the 179 it picks,
 * about a dozen open a file a retro changes, and hosted CI runs all of them again. So each run of the check notes what
 * every suite opened (scripts/trace-suite-reads.mjs) and keeps it here, and the next check runs the readers first.
 *
 * The list cannot go stale unnoticed: a suite counts as a non-reader only while its source is the one that was traced and
 * the trace is under two weeks old. A new or edited suite is unknown, and unknown suites run. A suite hosted CI failed after
 * the check had left it out is kept as a reader of everything, so a read the trace cannot see is missed once at most.
 */
export interface SuiteReads { sha256: string; reads: string[]; at: number }
export type SuiteReadsRecord = Record<string, SuiteReads>;

const TRACE_VALID_FOR_MS = 14 * 24 * 60 * 60 * 1000;
/** A read of the whole checkout, which every change touches. */
const READS_EVERYTHING = ".";

export function loadSuiteReads(path: string): SuiteReadsRecord {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as SuiteReadsRecord).filter(([, row]) =>
      typeof row?.sha256 === "string" && typeof row.at === "number" && Array.isArray(row.reads)));
  } catch {
    // No list yet, or a damaged one: every suite is then unknown, and unknown suites run.
    return {};
  }
}

function suiteHash(worktreePath: string, suite: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(join(worktreePath, suite))).digest("hex");
  } catch {
    // A suite that cannot be read has no trace that could still be valid.
    return undefined;
  }
}

const touches = (read: string, changed: string): boolean =>
  read === READS_EVERYTHING || read === changed || changed.startsWith(`${read}/`) || read.startsWith(`${changed}/`);

export interface SuiteReadsSplit { readers: string[]; unknown: string[]; others: string[] }

/** `readers` opened a changed path when last traced, `others` did not, and `unknown` have no valid trace. */
export function splitByReads(worktreePath: string, suites: readonly string[], changedPaths: readonly string[],
  record: SuiteReadsRecord, now: number): SuiteReadsSplit {
  const split: SuiteReadsSplit = { readers: [], unknown: [], others: [] };
  for (const suite of suites) {
    const row = Object.hasOwn(record, suite) ? record[suite] : undefined;
    const reads = row?.reads.some((read) => changedPaths.some((path) => touches(read, path))) ?? false;
    const valid = row !== undefined && now - row.at < TRACE_VALID_FOR_MS && suiteHash(worktreePath, suite) === row.sha256;
    (reads ? split.readers : valid ? split.others : split.unknown).push(suite);
  }
  return split;
}

/** Add what `traceFile` saw to the list at `path`. Only `suites` that passed are taken: a failed run may have read less. */
export function recordSuiteReads(path: string, worktreePath: string, traceFile: string, suites: readonly string[], now: number): void {
  let text: string;
  try {
    text = readFileSync(traceFile, "utf8");
  } catch {
    // Nothing was traced. The suites stay unknown and run again next time.
    return;
  }
  const record = loadSuiteReads(path);
  const ran = new Set(suites);
  for (const line of text.split("\n").filter(Boolean)) {
    const { suite, reads } = JSON.parse(line) as { suite: string; reads: string[] };
    const sha256 = ran.has(suite) ? suiteHash(worktreePath, suite) : undefined;
    if (sha256 === undefined) continue;
    // What hosted CI taught outlasts a new trace, until the suite itself changes.
    const prior = Object.hasOwn(record, suite) ? record[suite] : undefined;
    const kept = prior?.sha256 === sha256 && prior.reads.includes(READS_EVERYTHING) ? [READS_EVERYTHING] : [];
    record[suite] = { sha256, reads: [...new Set([...kept, ...reads])], at: now };
  }
  writeAtomic(path, `${JSON.stringify(record)}\n`);
}

/** The suites hosted CI failed that this check had left to it. Each is kept as a reader of everything from now on. */
export function learnFromHostedCi(path: string, worktreePath: string, leftToCi: readonly string[],
  failures: readonly { logTail: string }[], now: number): string[] {
  const named = new Set(failures.flatMap(({ logTail }) => logTail.match(/\btest\/[\w./-]+\.test\.tsx?\b/g) ?? []));
  const missed = leftToCi.filter((suite) => named.has(suite));
  if (missed.length === 0) return [];
  const record = loadSuiteReads(path);
  for (const suite of missed) record[suite] = { sha256: suiteHash(worktreePath, suite) ?? "", reads: [READS_EVERYTHING], at: now };
  writeAtomic(path, `${JSON.stringify(record)}\n`);
  return missed;
}

/** Log what hosted CI said about the suites this check left to it, and learn from a miss. Best effort: the pull request is
 *  already open, so nothing here may change what the retro does next. */
export async function recordHostedOutcome(input: {
  path: string; worktreePath: string; leftToCi: readonly string[]; prUrl: string; ci: "green" | "red" | "timeout" | "freshness_handoff";
  readFailures: () => Promise<readonly { name: string; logTail: string }[]>;
  log: (step: string, extra: Record<string, unknown>) => unknown; clock?: Clock;
}): Promise<void> {
  const row = { pr_url: input.prUrl, ci: input.ci, suites_left_to_ci: input.leftToCi.length };
  if (input.ci !== "green" && input.ci !== "red") {
    input.log("retro.hosted_outcome", { ...row, unread: "hosted CI gave no verdict while the retro waited" });
    return;
  }
  try {
    const failures = input.ci === "red" ? await input.readFailures() : [];
    const missed = learnFromHostedCi(input.path, input.worktreePath, input.leftToCi, failures, (input.clock ?? systemClock).now());
    input.log("retro.hosted_outcome", { ...row, failed_checks: failures.map(({ name }) => name), missed_suites: missed });
  } catch (error) {
    // Unread is said as unread, never as "nothing was missed".
    input.log("retro.hosted_outcome", { ...row, unread: String((error as Error)?.message ?? error) });
  }
}
