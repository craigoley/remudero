import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { systemClock, type Clock } from "./clock.js";
import { tornLineCouldBeStep } from "./draft-routing.js";
import { NEEDS_HUMAN_LABEL, type Escalation } from "./escalate.js";
import { appendLedger } from "./ledger.js";
import { PR_TERMINAL_STEP, prUrlKey } from "./ledger-carry.js";
import type { LedgerUnionRecordRead } from "./ledger-union.js";
import { isRecoveryEscalationCause, RECOVERY_STEPS, reconcilePrRecoveries, type RecoveryObservation } from "./pr-recovery-record.js";

const HISTORY_STEPS = [...RECOVERY_STEPS, PR_TERMINAL_STEP, "escalation.issue_opened"] as const;
const prKey = (pr: { repo: string; pr_number: number }) => `${pr.repo.toLowerCase()}#${pr.pr_number}`;

/** The recorder's part of the ledger, for the sweep's cached history reader. */
export const PR_RECOVERY_HISTORY_SLICE = { holder: "pr-recovery.history", steps: HISTORY_STEPS, version: "1" } as const;

/** A reader that loads every archive off the loop, and answers `current` from what that load kept. */
export interface PrRecoveryHistory {
  read: (stateDir: string) => Promise<LedgerUnionRecordRead>;
  current: (stateDir: string) => LedgerUnionRecordRead | Promise<LedgerUnionRecordRead>;
}

/** The row that says why a round's observations were kept back. Written when the reason changes, not each round. */
export const PR_RECOVERY_HELD_STEP = "sweep.pr_recovery_held";

/**
 * Why this history cannot be trusted, or undefined when it can. A damaged line counts only when it could have been a
 * recovery row: archives keep a line some other writer damaged for good, and one of those would hold every round.
 */
function incompleteReason(read: LedgerUnionRecordRead): string | undefined {
  if (read.coldExcluded !== undefined) return "archive-in-cold-storage";
  if (!read.ok || read.unread.length > 0) return "archive-unread";
  if (read.unclassified.length > 0) return "unknown-ledger-file";
  if (read.filesRead === 0 || !read.liveFileRead) return "live-ledger-unread";
  const damaged = read.tornLines === undefined ? read.torn
    : read.tornLines.filter(line => tornLineCouldBeStep(line, RECOVERY_STEPS)).length;
  return damaged > 0 ? "damaged-recovery-row" : undefined;
}

function withHistory(rows: readonly Record<string, unknown>[], observed: Map<string, RecoveryObservation>): RecoveryObservation[] {
  const listed = new Set([...observed].filter(([, pr]) => pr.state === "open").map(([key]) => key));
  for (const row of rows) {
    if (row.step === PR_TERMINAL_STEP && (row.state === "merged" || row.state === "closed")) {
      const key = prUrlKey(row.pr_url)?.toLowerCase();
      const at = (row.state === "merged" ? row.merged_at : row.closed_at) ?? row.ts;
      const atMs = typeof at === "string" ? Date.parse(at) : NaN;
      if (!key || typeof row.pr_number !== "number" || !key.endsWith(`#${row.pr_number}`) ||
          (row.state === "closed" && listed.has(key)) || !Number.isFinite(atMs)) continue;
      const prior = observed.get(key);
      if (!prior || prior.state === "open" || atMs > prior.atMs) observed.set(key, {
        repo: key.slice(0, key.lastIndexOf("#")), pr_number: row.pr_number, state: row.state, atMs,
        evidence: `${row.step} ${row.pr_url} ${row.state} at ${at}`,
      });
    }
    if (row.step !== "escalation.issue_opened" || typeof row.issue_url !== "string" ||
        !Array.isArray(row.labels) || !row.labels.includes(NEEDS_HUMAN_LABEL)) continue;
    const subject = row.triage_subject as Partial<Escalation> | undefined;
    if (!subject || !isRecoveryEscalationCause(subject.cause) || typeof subject.headSha !== "string") continue;
    const key = prUrlKey(`${subject.summary ?? ""}\n${subject.detail ?? ""}`)?.toLowerCase();
    const pr = key === undefined ? undefined : observed.get(key);
    if (pr?.state !== "open" || !pr.failures || subject.headSha.toLowerCase() !== pr.head_sha.toLowerCase()) continue;
    const failure = pr.failures.find(failure => failure.failureClass === subject.cause);
    if (failure) failure.escalated ??= row.issue_url;
    else pr.failures.push({ failureClass: subject.cause, owner: "operator", action: "answer escalation",
      sinceMs: Date.parse(String(row.ts)), evidence: row.issue_url, escalated: row.issue_url });
  }
  return [...observed.values()];
}

export function createPrRecoveryRecorder(
  ledgerPath: string,
  history: PrRecoveryHistory,
  clock: Clock = systemClock,
) {
  const stateDir = dirname(ledgerPath);
  const observations = new Map<string, RecoveryObservation>();
  let running: Promise<void> | undefined;
  let heldFor: string | undefined;
  const held = (reason: string, detail?: string): void => {
    if (reason === heldFor) return;
    try {
      appendLedger(ledgerPath, { run_id: "PR-RECOVERY", task_id: "SWEEP", step: PR_RECOVERY_HELD_STEP, reason,
        ...(detail === undefined ? {} : { error: detail }), observations: observations.size });
      heldFor = reason;
    } catch (error) {
      // The ledger itself may be what failed: the next round tries this row again.
      console.error(`pull request recovery hold not recorded: ${String(error)}`);
    }
  };
  const record = async (): Promise<void> => {
    let lock: DatabaseSync | undefined;
    try {
      const started = clock.now();
      const read = await history.read(stateDir);
      const unusable = incompleteReason(read);
      if (unusable !== undefined) return held(unusable);
      lock = new DatabaseSync(join(stateDir, "pr-recovery.lock.sqlite"), { timeout: 0 });
      lock.exec("BEGIN IMMEDIATE");
      const current = await history.current(stateDir);
      const historyReadMs = Math.max(0, clock.now() - started);
      const stale = incompleteReason(current);
      if (stale !== undefined) return held(stale);
      const result = reconcilePrRecoveries({ priorRows: current.rows,
        observed: withHistory(current.rows, new Map(observations)), nowMs: clock.now() });
      if (result.reason) throw new Error(result.reason);
      for (const row of result.transitions) appendLedger(ledgerPath, {
        run_id: "PR-RECOVERY", task_id: "SWEEP", ...row, history_read_ms: historyReadMs,
        pr_url: `https://github.com/${row.key.repo}/pull/${row.key.pr_number}`,
      });
      observations.clear();
      heldFor = undefined;
    } finally {
      lock?.close();
    }
  };
  return {
    observe(observed: readonly RecoveryObservation[]): void {
      for (const pr of observed) observations.set(prKey(pr), structuredClone(pr));
      if (running) return;
      // Even the reader's synchronous prelude runs after the sweep has handed off its observations.
      running = new Promise<void>(resolve => setImmediate(resolve)).then(record).catch(error => {
        console.error(`pull request recovery recording failed: ${String(error)}`);
        held("recording-failed", String(error));
      }).finally(() => { running = undefined; });
    },
    settled: (): Promise<void> => running ?? Promise.resolve(),
  };
}

const recorders = new Map<string, ReturnType<typeof createPrRecoveryRecorder>>();

/** Effects are rebuilt each poll; the ledger's recorder and running read survive those rebuilds. */
export function prRecoveryRecorder(ledgerPath: string, history: () => PrRecoveryHistory): ReturnType<typeof createPrRecoveryRecorder> {
  let recorder = recorders.get(ledgerPath);
  if (!recorder) recorders.set(ledgerPath, recorder = createPrRecoveryRecorder(ledgerPath, history()));
  return recorder;
}
