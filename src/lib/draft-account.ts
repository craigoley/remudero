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

/** True when a synthesized attempt reached a model: it cost money or counted a token. A cash request refused at its
 *  budget reservation before transport still writes `inbox.draft_synthesized`, with neither, and spent nothing. */
function attemptSpent(extra: Record<string, unknown> | undefined): boolean {
  if (typeof extra?.cost_usd === "number" && extra.cost_usd > 0) return true;
  const tokens = extra?.tokens;
  if (typeof tokens !== "object" || tokens === null) return false;
  return Object.values(tokens).some((n) => typeof n === "number" && n > 0);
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

/** Folds one ledger row the draft rung wrote into its proposal's account. */
export function observeDraftAccount(accounts: DraftAccounts, step: string, extra?: Record<string, unknown>): void {
  const proposalId = extra?.proposal_id;
  if (typeof proposalId !== "string" || !proposalId) return;
  switch (step) {
    case "inbox.draft_synthesized": {
      if (!attemptSpent(extra)) return;
      const found = account(accounts, proposalId);
      found.attempts++;
      if (typeof extra?.cost_usd === "number" && Number.isFinite(extra.cost_usd)) found.costUsd += extra.cost_usd;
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
    first_try_clean: result === "clean" && found.relints === 0 && !found.escalated,
    cost_usd: Math.round(found.costUsd * 1e6) / 1e6,
    relint_checks: found.relintChecks,
    unresolved_checks: unresolved,
  };
}
