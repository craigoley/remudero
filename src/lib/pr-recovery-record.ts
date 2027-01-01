import { createHash } from "node:crypto";
import { reconcileExternalEffect } from "./action-reconciliation.js";
import { fixedClock } from "./clock.js";
import type { EscalationCause } from "./escalate.js";
import { PR_BLOCKERS, PR_BLOCKER_OWNERS, type PrBlocker } from "./pr-blocker.js";

export type RecoveryClass = PrBlocker | EscalationCause;
const TERMINAL_OUTCOMES = ["resolved", "superseded_by_head", "merged", "closed", "escalated_to_human"] as const;
type TerminalOutcome = typeof TERMINAL_OUTCOMES[number];
type RecoveryPr = { repo: string; pr_number: number };
type RecoveryHead = RecoveryPr & { head_sha: string };
export type RecoveryKey = RecoveryHead & { failure_class: RecoveryClass };
type RecoveryPair = { head_sha: string; base_sha: string };
export type RecoveryEvidence = RecoveryPair & { observed_at: string };
export type RecoveryPrRead = RecoveryPr & RecoveryPair & { state: "open" | "closed" | "merged" };

export type RecoveryObservation = (RecoveryPr & {
  state: "merged" | "closed";
  evidence: string;
  atMs: number;
}) | (RecoveryHead & {
  state: "open";
  evidence: string;
  pair?: RecoveryEvidence;
  conflictPair?: RecoveryEvidence;
  // Missing means this pass could see the head but could not judge its blockers.
  failures?: RecoveryFailure[];
});

export interface RecoveryFailure {
  failureClass: RecoveryClass;
  owner?: string;
  action: string;
  sinceMs: number;
  sloMs?: number;
  evidence: string;
  acted?: { id: string; outcome: string };
  escalated?: string;
}

type Opened = {
  step: "pr.recovery.opened";
  owner: string;
  action: string;
  observed_at: string;
  wake_at: string | null;
  deadline_at: string | null;
  evidence: string;
};
type Transition = Opened
  | ({ step: "pr.recovery.evidence" } & RecoveryEvidence)
  | { step: "pr.recovery.acted"; action: string; outcome: string }
  | { step: "pr.recovery.woke"; at: string; action?: string; deadline_at?: string }
  | { step: "pr.recovery.terminal"; outcome: TerminalOutcome; evidence: string; issue_number?: number };
type RecoveryRow = Transition & { key: RecoveryKey; transition_id: string };
type RecoveryState = {
  key: RecoveryKey;
  opened?: Opened;
  evidence?: RecoveryEvidence;
  woke?: { at: string; deadline_at?: string };
  actedAfterWake?: boolean;
  terminal?: TerminalOutcome;
  operations?: Map<string, RecoveryOperationReceipt>;
};

const OPERATION_STEP = "pr.recovery.operation";
export const RECOVERY_STEPS = ["pr.recovery.opened", "pr.recovery.evidence", "pr.recovery.acted",
  "pr.recovery.woke", "pr.recovery.terminal", OPERATION_STEP] as const;
const RECOVERY_ACTIONS = ["fix-dispatch", "update-branch", "rerun", "escalate"] as const;
export type RecoveryAction = typeof RECOVERY_ACTIONS[number];
const OPERATION_PHASES = ["pending", "applied", "refused", "stale", "unobservable"] as const;
export type RecoveryOperationReceipt = {
  step: typeof OPERATION_STEP;
  key: RecoveryKey;
  base_sha: string | null;
  action: string;
  transition_id: string;
  phase: typeof OPERATION_PHASES[number];
  ts?: string;
  reason?: string;
  evidence?: string;
};
const ESCALATION_CAUSES: readonly EscalationCause[] = ["stage-stall", "ci", "review", "conflict"];
const HEAD_SHA = /^[0-9a-f]{40}$/i;
const iso = (ms: number) => fixedClock(ms).iso();

export function isRecoveryEscalationCause(value: unknown): value is EscalationCause {
  return ESCALATION_CAUSES.includes(value as EscalationCause);
}

function ownsEscalation(failureClass: RecoveryClass): boolean {
  return isRecoveryEscalationCause(failureClass) && failureClass !== "stage-stall";
}

function isRecoveryStep(value: unknown): value is typeof RECOVERY_STEPS[number] {
  return RECOVERY_STEPS.includes(value as typeof RECOVERY_STEPS[number]);
}

const prKey = (pr: RecoveryPr) => JSON.stringify([pr.repo.toLowerCase(), pr.pr_number]);
const recordKey = (key: RecoveryKey) => JSON.stringify([prKey(key), key.head_sha.toLowerCase(), key.failure_class]);
const operationKey = (op: Pick<RecoveryOperationReceipt, "key" | "base_sha" | "action" | "transition_id">) =>
  JSON.stringify([recordKey(op.key), op.base_sha, op.action, op.transition_id]);

function isRecoveryKey(key: unknown): key is RecoveryKey {
  if (typeof key !== "object" || key === null) return false;
  const { repo, pr_number, head_sha, failure_class } = key as Record<string, unknown>;
  return typeof repo === "string" && /^[^/]+\/[^/]+$/.test(repo) &&
    typeof pr_number === "number" && Number.isSafeInteger(pr_number) && pr_number > 0 &&
    typeof head_sha === "string" && HEAD_SHA.test(head_sha) &&
    (PR_BLOCKERS.includes(failure_class as PrBlocker) || isRecoveryEscalationCause(failure_class));
}

function isRecoveryDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function readRecoveryRecords(priorRows: readonly Record<string, unknown>[], { allowUnidentifiedOpenings = false } = {}) {
  const records = new Map<string, RecoveryState>();
  const seen = new Set<string>();
  let unidentifiedOpening = false;
  for (const row of priorRows) {
    if (!isRecoveryStep(row.step)) continue;
    if (!isRecoveryKey(row.key)) {
      if (!allowUnidentifiedOpenings || row.step !== "pr.recovery.opened") return undefined;
      unidentifiedOpening = true;
      continue;
    }
    if (typeof row.transition_id !== "string" || !/^[0-9a-f]{64}$/.test(row.transition_id)) return undefined;
    const id = recordKey(row.key);
    if (row.step !== OPERATION_STEP && seen.has(row.transition_id)) continue;
    const state: RecoveryState = records.get(id) ?? { key: row.key };
    records.set(id, state);
    if (row.step === OPERATION_STEP) {
      if ((row.base_sha !== null && (typeof row.base_sha !== "string" || !HEAD_SHA.test(row.base_sha))) ||
          typeof row.action !== "string" || !OPERATION_PHASES.includes(row.phase as RecoveryOperationReceipt["phase"]) ||
          (row.phase === "applied" && typeof row.evidence !== "string") ||
          ((row.phase === "pending" || row.phase === "applied") &&
            (row.base_sha === null || !RECOVERY_ACTIONS.includes(row.action as RecoveryAction)))) return undefined;
      const receipt = row as RecoveryOperationReceipt;
      const operations = state.operations ??= new Map();
      const op = operationKey(receipt);
      const prior = operations.get(op);
      if (prior?.phase !== "applied" && (prior?.phase !== "pending" || receipt.phase === "applied")) operations.set(op, receipt);
      continue;
    }
    seen.add(row.transition_id);
    if (row.step === "pr.recovery.opened") {
      if (!isRecoveryDate(row.observed_at) || (row.wake_at !== null && !isRecoveryDate(row.wake_at)) ||
          (row.deadline_at !== null && !isRecoveryDate(row.deadline_at)) || typeof row.owner !== "string" ||
          typeof row.action !== "string" || typeof row.evidence !== "string") return undefined;
      state.opened ??= row as Opened;
    }
    if (row.step === "pr.recovery.evidence") {
      if (typeof row.base_sha !== "string" || !HEAD_SHA.test(row.base_sha) || row.head_sha !== state.key.head_sha ||
          !isRecoveryDate(row.observed_at)) return undefined;
      if (!state.evidence || Date.parse(row.observed_at) >= Date.parse(state.evidence.observed_at)) state.evidence = row as RecoveryEvidence;
    }
    if (row.step === "pr.recovery.acted") {
      if (typeof row.action !== "string" || typeof row.outcome !== "string") return undefined;
      if (state.woke && (!isRecoveryDate(row.ts) || Date.parse(row.ts) >= Date.parse(state.woke.at))) state.actedAfterWake = true;
    }
    if (row.step === "pr.recovery.woke") {
      if (!isRecoveryDate(row.at) || (row.deadline_at !== undefined && !isRecoveryDate(row.deadline_at))) return undefined;
      state.woke ??= { at: row.at, deadline_at: row.deadline_at };
    }
    if (row.step === "pr.recovery.terminal") {
      if (!TERMINAL_OUTCOMES.includes(row.outcome as TerminalOutcome) || typeof row.evidence !== "string") return undefined;
      state.terminal ??= row.outcome as TerminalOutcome;
    }
  }
  if ([...records.values()].some(state => state.opened === undefined)) return undefined;
  return { records, seen, unidentifiedOpening };
}

export function recoveryRecordFor(read: ReturnType<typeof readRecoveryRecords>, key: RecoveryKey) {
  return read?.records.get(recordKey(key));
}

export function matchesRecoveryPr(key: RecoveryPr, live: RecoveryPrRead): boolean {
  return prKey(key) === prKey(live);
}

/** The caller holds the recovery lock from the history read through the receipt append. */
export async function fencedRecoveryAction(record: { key: RecoveryKey; evidence?: RecoveryEvidence }, {
  action, transitionId, readPr, act, readPostcondition, priorReceipts, writeReceipt, nowMs, baseSha = record.evidence?.base_sha ?? null,
}: {
  action: string;
  transitionId: string;
  readPr: () => Promise<RecoveryPrRead | undefined>;
  act?: () => unknown | Promise<unknown>;
  readPostcondition: () => Promise<string | undefined>;
  priorReceipts: ReadonlyMap<string, RecoveryOperationReceipt> | undefined;
  writeReceipt: (receipt: RecoveryOperationReceipt) => void;
  nowMs: number;
  baseSha?: string | null;
}): Promise<RecoveryOperationReceipt | undefined> {
  const op = { step: OPERATION_STEP, key: record.key, base_sha: baseSha, action, transition_id: transitionId } as const;
  const id = operationKey(op);
  const prior = priorReceipts?.get(id);
  const write = (phase: RecoveryOperationReceipt["phase"], fields: Pick<RecoveryOperationReceipt, "reason" | "evidence"> = {}) => {
    if (prior?.phase === phase && prior.reason === fields.reason && prior.evidence === fields.evidence) return prior;
    const receipt = { ...op, phase, ...fields };
    writeReceipt(receipt);
    return receipt;
  };
  if (prior?.phase === "applied") return prior;
  let pending = prior;
  let attemptFailure: { reason: string } | undefined;
  if (pending?.phase !== "pending") {
    if (!act) return prior;
    if (!RECOVERY_ACTIONS.includes(action as RecoveryAction)) return write("refused", { reason: "recovery_action_not_allowed" });
    const observed = record.evidence;
    if (!observed || !baseSha || !HEAD_SHA.test(baseSha) || !isRecoveryDate(observed.observed_at)) {
      return write("unobservable", { reason: "recovery_evidence_unobservable" });
    }
    if (observed.head_sha !== record.key.head_sha || observed.base_sha !== baseSha || Date.parse(observed.observed_at) > nowMs) {
      return write("stale", { reason: "recovery_evidence_pair_mismatch" });
    }
    const live = await Promise.resolve().then(readPr).catch((error: unknown) =>
      ({ error: error instanceof Error ? error.name : "unknown" }));
    if (!live || "error" in live || !HEAD_SHA.test(live.head_sha) || !HEAD_SHA.test(live.base_sha)) {
      return write("unobservable", { reason: "recovery_pr_read_unobservable" });
    }
    if (!matchesRecoveryPr(record.key, live)) return write("stale", { reason: "recovery_pr_identity_moved" });
    if (live.state !== "open") return write("stale", { reason: `recovery_pr_${live.state}` });
    if (live.head_sha !== observed.head_sha) return write("stale", { reason: "recovery_pr_head_moved" });
    if (live.base_sha !== observed.base_sha) return write("stale", { reason: "recovery_pr_base_moved" });
    pending = write("pending");
    try {
      await act();
    } catch (error) {
      attemptFailure = { reason: `recovery_action_failed: ${error instanceof Error ? error.name : "unknown"}` };
    }
  }
  const at = iso(nowMs);
  const authority = { capabilityGrantId: "pr-recovery", expiresAt: at, budgetUsd: 0, spentUsd: 0, retryCostUsd: 0 };
  let evidence: string | undefined;
  const result = await reconcileExternalEffect({
    originatingActionId: transitionId, originatingReceiptId: id, idempotencyKey: id,
    capabilityGrantId: authority.capabilityGrantId, authority, connector: "pr-recovery",
    targetIdentity: recordKey(record.key), requestedOperation: action,
    preconditionSnapshot: { head_sha: record.key.head_sha, base_sha: baseSha },
    expectedPostconditions: [{ path: "verified", equals: true }],
    attempt: { outcome: "applied", attemptNumber: 1, maxAttempts: 1, idempotent: false },
    freshnessMs: 0, now: fixedClock(nowMs).date,
    observe: async () => {
      evidence = await readPostcondition();
      return { observedAt: at, observedState: { verified: evidence !== undefined } };
    },
  });
  return result.safeToComplete ? write("applied", { evidence }) : {
    ...pending, reason: "recovery_postcondition_pending", ...attemptFailure,
  };
}

export function recoveryTransition(key: RecoveryKey, transition: Transition, cause: string): RecoveryRow {
  const transition_id = createHash("sha256").update(JSON.stringify([recordKey(key), transition.step, cause])).digest("hex");
  return { key, ...transition, transition_id };
}

export function recoveryEscalationGate(record: RecoveryState | undefined, nowMs: number):
  | { kind: "defer"; owner: string; deadline_at: string | null; delivered?: true; acted?: true }
  | { kind: "wake"; owner: string; action: string; wake_at: string; deadline_at: string }
  | { kind: "escalate"; missed?: { owner: string; deadline_at: string } } {
  const opened = record?.opened;
  if (!opened) return { kind: "escalate" };
  const { owner, wake_at } = opened;
  const deadline_at = record.woke?.deadline_at ?? opened.deadline_at;
  if (record.terminal === "escalated_to_human") return { kind: "defer", owner, deadline_at, delivered: true };
  if (record.terminal || owner.toLowerCase() === "none") return { kind: "escalate" };
  if (!record.woke && wake_at !== null && nowMs >= Date.parse(wake_at)) {
    const wakeMs = Date.parse(wake_at);
    const deadlineMs = deadline_at === null ? wakeMs : Date.parse(deadline_at);
    const windowMs = deadlineMs > wakeMs ? deadlineMs - wakeMs : Math.max(1, wakeMs - Date.parse(opened.observed_at));
    return { kind: "wake", owner, action: opened.action, wake_at,
      deadline_at: deadlineMs > nowMs ? iso(deadlineMs) : iso(nowMs + windowMs) };
  }
  if (record.woke && !record.actedAfterWake && deadline_at !== null && nowMs >= Date.parse(deadline_at)) {
    return { kind: "escalate", missed: { owner, deadline_at } };
  }
  return { kind: "defer", owner, deadline_at, ...(record.actedAfterWake ? { acted: true } : {}) };
}

/** Absence from the pass is unknown. Only a positive observation can end a record. */
export function reconcilePrRecoveries({ priorRows, observed, nowMs }: {
  priorRows: readonly Record<string, unknown>[] | undefined;
  observed: readonly RecoveryObservation[];
  nowMs: number;
}): { transitions: RecoveryRow[]; reason?: "reconcile_unreadable" } {
  const read = priorRows && readRecoveryRecords(priorRows);
  if (!read) return { transitions: [], reason: "reconcile_unreadable" };
  const { records, seen } = read;

  const transitions: RecoveryRow[] = [];
  const emit = (key: RecoveryKey, transition: Transition, cause: string) => {
    const row = recoveryTransition(key, transition, cause);
    const { transition_id } = row;
    if (seen.has(transition_id)) return;
    seen.add(transition_id);
    transitions.push(row);
  };
  const end = (state: RecoveryState, outcome: TerminalOutcome, evidence: string) => {
    emit(state.key, { step: "pr.recovery.terminal", outcome, evidence }, JSON.stringify([outcome, evidence]));
    state.terminal = outcome;
  };
  const observations = new Map(observed.filter(pr => pr.state !== "open" || HEAD_SHA.test(pr.head_sha))
    .map(pr => [prKey(pr), pr]));
  for (const state of records.values()) {
    const pr = observations.get(prKey(state.key));
    if (state.terminal || !pr || hasUnsettledRecoveryOperation(state)) continue;
    if (pr.state !== "merged" && (pr.state === "open" ? nowMs : pr.atMs) < Date.parse(state.opened!.observed_at)) continue;
    if (pr.state !== "open") end(state, pr.state, pr.evidence);
    else if (pr.head_sha.toLowerCase() !== state.key.head_sha.toLowerCase()) {
      end(state, "superseded_by_head", `observed head ${pr.head_sha}`);
    } else if (pr.failures && !pr.failures.some(failure => failure.failureClass === state.key.failure_class)) {
      end(state, "resolved", pr.evidence);
    }
  }

  for (const pr of observations.values()) {
    if (pr.state !== "open" || !pr.failures) continue;
    for (const failure of pr.failures) {
      const key: RecoveryKey = { repo: pr.repo.toLowerCase(), pr_number: pr.pr_number,
        head_sha: pr.head_sha.toLowerCase(), failure_class: failure.failureClass };
      if (!isRecoveryKey(key)) continue;
      const id = recordKey(key);
      const state: RecoveryState = records.get(id) ?? { key };
      if (state.terminal || (state.opened && nowMs < Date.parse(state.opened.observed_at))) continue;
      if (!state.opened) {
        const due = failure.sloMs === undefined ? null : iso(failure.sinceMs + failure.sloMs);
        const owner = failure.owner ?? (PR_BLOCKERS.includes(failure.failureClass as PrBlocker)
          ? PR_BLOCKER_OWNERS[failure.failureClass as PrBlocker] : "operator");
        state.opened = { step: "pr.recovery.opened", owner, action: failure.action, observed_at: iso(nowMs),
          wake_at: due, deadline_at: failure.sloMs !== undefined && ownsEscalation(failure.failureClass)
            ? iso(failure.sinceMs + 2 * failure.sloMs) : due, evidence: failure.evidence };
        emit(key, state.opened, String(failure.sinceMs));
        records.set(id, state);
      }
      const pair = failure.failureClass === "conflict" ? pr.conflictPair : pr.pair;
      if (ownsEscalation(key.failure_class) && pair?.head_sha === key.head_sha && pair.base_sha !== state.evidence?.base_sha &&
          HEAD_SHA.test(pair.base_sha) && isRecoveryDate(pair.observed_at) &&
          (!state.evidence || Date.parse(pair.observed_at) >= Date.parse(state.evidence.observed_at))) {
        emit(key, { step: "pr.recovery.evidence", ...pair }, JSON.stringify([pair.base_sha, pair.observed_at]));
      }
      if (failure.acted) {
        emit(key, { step: "pr.recovery.acted", action: failure.action, outcome: failure.acted.outcome }, failure.acted.id);
      }
      if (failure.escalated !== undefined && !hasUnsettledRecoveryOperation(state)) end(state, "escalated_to_human", failure.escalated);
      else if (!ownsEscalation(failure.failureClass) && !state.woke &&
          state.opened.wake_at !== null && nowMs >= Date.parse(state.opened.wake_at)) {
        emit(key, { step: "pr.recovery.woke", at: iso(nowMs) }, state.opened.wake_at);
        state.woke = { at: iso(nowMs) };
      }
    }
  }
  return { transitions };
}

function hasUnsettledRecoveryOperation(state: RecoveryState): boolean {
  return [...(state.operations?.values() ?? [])].some(op => op.phase === "pending" || op.phase === "applied");
}
