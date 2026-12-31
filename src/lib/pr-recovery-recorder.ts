import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { systemClock, type Clock } from "./clock.js";
import { NEEDS_HUMAN_LABEL, type Escalation } from "./escalate.js";
import { appendLedger } from "./ledger.js";
import { PR_TERMINAL_STEP, prUrlKey } from "./ledger-carry.js";
import { createLedgerRotationMemo, readLedgerUnionRecordsMemoized, readLedgerUnionRecordsSync,
  type LedgerUnionRecordRead } from "./ledger-union.js";
import { isRecoveryEscalationCause, reconcilePrRecoveries, type RecoveryObservation } from "./pr-recovery-record.js";

const HISTORY_STEPS = ["pr.recovery.opened", "pr.recovery.acted", "pr.recovery.woke", "pr.recovery.terminal",
  PR_TERMINAL_STEP, "escalation.issue_opened"];
const prKey = (pr: { repo: string; pr_number: number }) => `${pr.repo.toLowerCase()}#${pr.pr_number}`;

function createRecoveryHistory() {
  const memo = createLedgerRotationMemo(rows => rows.filter(row => HISTORY_STEPS.includes(String(row.step))), {
    holder: "sweep.pr-recovery-history", requireObjects: true, durableDigest: { reducerVersion: "1" },
  });
  const options = { step: HISTORY_STEPS, refuseIncomplete: true };
  return {
    read: (stateDir: string) => readLedgerUnionRecordsMemoized(stateDir, memo, options),
    current: (stateDir: string) => {
      const pass = memo.pass();
      const read = readLedgerUnionRecordsSync(stateDir, { ...options, rotationRecords: pass.rotationRecords });
      // A rotation arriving between the warm read and the lock is left for the next observation.
      return pass.complete() ? read : { ...read, ok: false };
    },
  };
}

function complete(read: LedgerUnionRecordRead): boolean {
  return read.ok && read.coldExcluded === undefined && read.filesRead > 0 && read.liveFileRead &&
    read.torn === 0 && read.unclassified.length === 0;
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
  history: ReturnType<typeof createRecoveryHistory> = createRecoveryHistory(),
  clock: Clock = systemClock,
) {
  const stateDir = dirname(ledgerPath);
  const observations = new Map<string, RecoveryObservation>();
  let running: Promise<void> | undefined;
  const record = async (): Promise<void> => {
    let lock: DatabaseSync | undefined;
    try {
      const started = clock.now();
      const read = await history.read(stateDir);
      const historyReadMs = Math.max(0, clock.now() - started);
      if (!complete(read)) return;
      lock = new DatabaseSync(join(stateDir, "pr-recovery.lock.sqlite"), { timeout: 0 });
      lock.exec("BEGIN IMMEDIATE");
      const current = history.current(stateDir);
      if (!complete(current)) return;
      const result = reconcilePrRecoveries({ priorRows: current.rows,
        observed: withHistory(current.rows, new Map(observations)), nowMs: clock.now() });
      if (result.reason) throw new Error(result.reason);
      for (const row of result.transitions) appendLedger(ledgerPath, {
        run_id: "PR-RECOVERY", task_id: "SWEEP", ...row, history_read_ms: historyReadMs,
        pr_url: `https://github.com/${row.key.repo}/pull/${row.key.pr_number}`,
      });
      observations.clear();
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
      }).finally(() => { running = undefined; });
    },
    settled: (): Promise<void> => running ?? Promise.resolve(),
  };
}

const recorders = new Map<string, ReturnType<typeof createPrRecoveryRecorder>>();

/** Effects are rebuilt each poll; the ledger's recorder and running read survive those rebuilds. */
export function prRecoveryRecorder(ledgerPath: string): ReturnType<typeof createPrRecoveryRecorder> {
  let recorder = recorders.get(ledgerPath);
  if (!recorder) recorders.set(ledgerPath, recorder = createPrRecoveryRecorder(ledgerPath));
  return recorder;
}
