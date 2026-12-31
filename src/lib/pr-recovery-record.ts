import { createHash } from "node:crypto";
import { fixedClock } from "./clock.js";
import type { EscalationCause } from "./escalate.js";
import { PR_BLOCKERS, PR_BLOCKER_OWNERS, type PrBlocker } from "./pr-blocker.js";

export type RecoveryClass = PrBlocker | EscalationCause;
const TERMINAL_OUTCOMES = ["resolved", "superseded_by_head", "merged", "closed", "escalated_to_human"] as const;
type TerminalOutcome = typeof TERMINAL_OUTCOMES[number];
type RecoveryPr = { repo: string; pr_number: number };
type RecoveryHead = RecoveryPr & { head_sha: string };
export type RecoveryKey = RecoveryHead & { failure_class: RecoveryClass };

export type RecoveryObservation = (RecoveryPr & {
  state: "merged" | "closed";
  evidence: string;
  atMs: number;
}) | (RecoveryHead & {
  state: "open";
  evidence: string;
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
  | { step: "pr.recovery.acted"; action: string; outcome: string }
  | { step: "pr.recovery.woke"; at: string; action?: string; deadline_at?: string }
  | { step: "pr.recovery.terminal"; outcome: TerminalOutcome; evidence: string; issue_number?: number };
type RecoveryRow = Transition & { key: RecoveryKey; transition_id: string };
type RecoveryState = {
  key: RecoveryKey;
  opened?: Opened;
  woke?: { at: string; deadline_at?: string };
  actedAfterWake?: boolean;
  terminal?: TerminalOutcome;
};

export const RECOVERY_STEPS = ["pr.recovery.opened", "pr.recovery.acted", "pr.recovery.woke", "pr.recovery.terminal"] as const;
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

export function readRecoveryRecords(priorRows: readonly Record<string, unknown>[]) {
  const records = new Map<string, RecoveryState>();
  const seen = new Set<string>();
  for (const row of priorRows) {
    if (!isRecoveryStep(row.step)) continue;
    if (!isRecoveryKey(row.key) || typeof row.transition_id !== "string" || !/^[0-9a-f]{64}$/.test(row.transition_id)) {
      return undefined;
    }
    if (seen.has(row.transition_id)) continue;
    seen.add(row.transition_id);
    const id = recordKey(row.key);
    const state: RecoveryState = records.get(id) ?? { key: row.key };
    records.set(id, state);
    if (row.step === "pr.recovery.opened") {
      if (!isRecoveryDate(row.observed_at) || (row.wake_at !== null && !isRecoveryDate(row.wake_at)) ||
          (row.deadline_at !== null && !isRecoveryDate(row.deadline_at)) || typeof row.owner !== "string" ||
          typeof row.action !== "string" || typeof row.evidence !== "string") return undefined;
      state.opened ??= row as Opened;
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
  return { records, seen };
}

export function recoveryRecordFor(read: ReturnType<typeof readRecoveryRecords>, key: RecoveryKey) {
  return read?.records.get(recordKey(key));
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
    if (state.terminal || !pr) continue;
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
      if (failure.acted) {
        emit(key, { step: "pr.recovery.acted", action: failure.action, outcome: failure.acted.outcome }, failure.acted.id);
      }
      if (failure.escalated !== undefined) end(state, "escalated_to_human", failure.escalated);
      else if (!ownsEscalation(failure.failureClass) && !state.woke &&
          state.opened.wake_at !== null && nowMs >= Date.parse(state.opened.wake_at)) {
        emit(key, { step: "pr.recovery.woke", at: iso(nowMs) }, state.opened.wake_at);
        state.woke = { at: iso(nowMs) };
      }
    }
  }
  return { transitions };
}
