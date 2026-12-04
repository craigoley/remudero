/**
 * ONE ROW PER DRAFTED PROPOSAL: what its draft cost in attempts, redrafts and money.
 *
 * Why (2026-12-04): whether the 2026-11-28 redraft fixes (#21151 autofix, #21152 invariant rule,
 * #21159 cited index) worked could only be answered by a hand read of the host ledger. The
 * per-attempt rows it needs (`inbox.draft_synthesized`, `inbox.draft_relint`) are not retained, so a
 * rotation archives them within minutes, and a relint row named its violations by message only. The
 * draft rung now folds those rows into one `inbox.draft_account` row per proposal, retained live, and
 * `scripts/fleet-heartbeat.sh` publishes attempts per proposal, the first-try clean rate, cost and the
 * checks that cause redrafts from the newest of them.
 */

/** The steps of one proposal's draft that its account folds in; every other step is ignored. */
export const DRAFT_ACCOUNT_STEPS = ["inbox.draft_synthesized", "inbox.draft_relint", "inbox.draft_autofixed",
  "inbox.draft_escalated"] as const;

/** The parts of a worker result's receipt the account reads; a `WorkerResult` satisfies it. */
interface DraftWorkerReceipt {
  isError: boolean;
  budgetRefused?: boolean;
  budgetReservedUsd?: number;
  budgetSettledUsd?: number;
  costUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number };
  servedModel?: string | null;
  sessionId: string;
  text: string;
  blocks: readonly unknown[];
}

/**
 * True when a worker result's own receipt proves the provider ran no request: the zero-work budget refusal the draft
 * router keeps out of its quality samples (worker.ts `notInvokedBudgetRefusal`, repeated here because worker.ts is
 * outside this change). A cash request refused at its budget reservation still writes `inbox.draft_synthesized`, so the
 * rung keeps that row out of the account. `budgetRefused` alone does not qualify: a refusal after paid turns, or an
 * answer whose usage went unreported, still spent an attempt.
 */
export function draftWorkerRanNoRequest(result: DraftWorkerReceipt): boolean {
  return result.isError && result.budgetRefused === true &&
    result.budgetReservedUsd === 0 && result.budgetSettledUsd === 0 && result.costUsd === 0 &&
    result.tokens.input === 0 && result.tokens.output === 0 && result.tokens.cacheRead === 0 && result.tokens.cacheCreation === 0 &&
    result.servedModel === null && result.sessionId === "" && result.text === "" && result.blocks.length === 0;
}

export interface DraftAccount {
  attempts: number;
  /** Redrafts: relints, plus a rescue of a draft the bounded attempts left dirty or without a fragment. */
  relints: number;
  autofixed: number;
  escalated: boolean;
  costUsd: number;
  /** Per lint check, how many redrafts it caused (a check counts once per redraft). */
  relintChecks: Record<string, number>;
  /** The checks still failing on the draft that was kept; undefined until the rung settles it. */
  unresolved?: string[];
  /** The lowest attempt this account synthesized, less the slots before it that ran no request: above 1 on a resume. */
  firstAttempt?: number;
  /** Attempt slots whose worker ran no request; the next attempt that ran one takes their place. */
  unspent?: number;
}

export type DraftAccounts = Map<string, DraftAccount>;

function account(accounts: DraftAccounts, proposalId: string): DraftAccount {
  let found = accounts.get(proposalId);
  if (!found) {
    found = { attempts: 0, relints: 0, autofixed: 0, escalated: false, costUsd: 0, relintChecks: {} };
    accounts.set(proposalId, found);
  }
  return found;
}

/** One redraft, and each distinct check that caused it. */
function redraft(found: DraftAccount, extra: Record<string, unknown> | undefined): void {
  found.relints++;
  const checks = Array.isArray(extra?.checks) ? extra.checks.filter((c): c is string => typeof c === "string") : [];
  for (const check of new Set(checks)) found.relintChecks[check] = (found.relintChecks[check] ?? 0) + 1;
}

/** A cash ladder rung that answered and was paid, then fell through to another deployment, is spend the final row omits. */
export function observeDraftFallback(accounts: DraftAccounts, proposalId: string, result: Pick<DraftWorkerReceipt, "costUsd">): void {
  if (Number.isFinite(result.costUsd) && result.costUsd > 0) account(accounts, proposalId).costUsd += result.costUsd;
}

/** Folds one ledger row the draft rung wrote into its proposal's account. */
export function observeDraftAccount(accounts: DraftAccounts, step: string, extra?: Record<string, unknown>): void {
  const proposalId = extra?.proposal_id;
  if (typeof proposalId !== "string" || !proposalId) return;
  switch (step) {
    case "inbox.draft_synthesized": {
      const found = account(accounts, proposalId);
      found.attempts++;
      if (typeof extra?.cost_usd === "number" && Number.isFinite(extra.cost_usd)) found.costUsd += extra.cost_usd;
      if (typeof extra?.attempt === "number" && Number.isInteger(extra.attempt) && extra.attempt > 0) {
        const slot = extra.attempt - (found.unspent ?? 0);
        found.firstAttempt = Math.min(found.firstAttempt ?? slot, slot);
      }
      return;
    }
    case "inbox.draft_relint":
      redraft(account(accounts, proposalId), extra);
      return;
    case "inbox.draft_autofixed":
      account(accounts, proposalId).autofixed++;
      return;
    case "inbox.draft_escalated": {
      const found = account(accounts, proposalId);
      found.escalated = true;
      // A rescue of a draft still dirty, or missing its fragment, after the bounded attempts is one more redraft.
      if (Array.isArray(extra?.checks)) redraft(found, extra);
      return;
    }
  }
}

/**
 * An attempt slot that ran no request (a cash refusal at its reservation, or a skip before transport): the next attempt
 * that does run takes the slot, so a rescue that answers in its place is that slot's attempt, not a redraft of it.
 */
export function skipDraftAttempt(accounts: DraftAccounts, proposalId: string): void {
  const found = account(accounts, proposalId);
  found.unspent = (found.unspent ?? 0) + 1;
}

/** Records the checks still failing on the draft the rung keeps. */
export function settleDraftAccount(accounts: DraftAccounts, proposalId: string, checks: readonly string[]): void {
  account(accounts, proposalId).unresolved = [...new Set(checks)];
}

/** The `inbox.draft_account` row for a proposal whose draft spent at least one attempt, else undefined. */
export function draftAccountRow(found: DraftAccount | undefined, proposalId: string, draftInputKey: string,
  outcome: { ok: boolean; cashDeferred?: boolean }): Record<string, unknown> | undefined {
  if (!found || found.attempts === 0) return undefined;
  const unresolved = found.unresolved ?? [];
  const result = !outcome.ok ? (outcome.cashDeferred ? "deferred" : "failed") : unresolved.length === 0 ? "clean" : "dirty";
  return {
    proposal_id: proposalId,
    draft_input_key: draftInputKey,
    outcome: result,
    attempts: found.attempts,
    relints: found.relints,
    autofixed: found.autofixed,
    escalated: found.escalated,
    // A resumed cash attempt above 1 answered an earlier attempt's redraft, so it is never the first try. An escalation
    // counts as a redraft only when it carries checks; one standing in for a slot that ran no request is the first try.
    first_try_clean: result === "clean" && found.relints === 0 && (found.firstAttempt ?? 1) === 1,
    cost_usd: Math.round(found.costUsd * 1e6) / 1e6,
    relint_checks: found.relintChecks,
    unresolved_checks: unresolved,
  };
}
