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

/** The parts of a worker result's receipt the account reads; a `WorkerResult` satisfies it. */
interface DraftWorkerReceipt {
  isError: boolean;
  provider?: string;
  requestEfforts?: readonly { requests: number }[];
  budgetRefused?: boolean;
  budgetReservedUsd?: number;
  budgetSettledUsd?: number;
  costUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number };
  servedModel?: string | null;
  routedModel?: string | null;
  model?: string | null;
  sessionId: string;
  text: string;
  blocks: readonly unknown[];
  notStarted?: string;
}

/**
 * True when a worker result's own receipt proves the provider ran no request: the zero-work budget refusal the draft
 * router keeps out of its quality samples (worker.ts `notInvokedBudgetRefusal`, repeated here because worker.ts is
 * outside this change). `budgetRefused` alone does not qualify: a refusal after paid turns, or an answer whose usage
 * went unreported, still spent an attempt.
 */
export function draftWorkerRanNoRequest(result: DraftWorkerReceipt): boolean {
  // Cash receipts record each actual transport call. An empty, present list proves a pre-transport refusal.
  if (result.provider === "cash" && Array.isArray(result.requestEfforts)) {
    return result.requestEfforts.reduce((total, row) => total + row.requests, 0) === 0;
  }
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
  /** The lowest numbered attempt this pass spawned: above 1 when the rung resumed a saved cash attempt. */
  firstAttempt?: number;
  /** Whether the newest spawn ran a request: only a draft a request produced can cause a redraft. */
  lastRan?: boolean;
  /** Per model that ran a request: the attempts it answered, its cost and its tokens, so the beat can say why an attempt costs more. */
  models: Record<string, DraftModelSpend>;
  /** Per `<model>:<shape>`, the answers that missed the fragment contract (no parseable FRAGMENT and STAMP), so the beat
   *  can say which model misses it and how, without a hand read of the host ledger (2026-12-13). A shape is one of
   *  `release` (a RELEASE that did not validate), `empty` or `empty-<cause>` (OpenWeightEmptyReply), `error-<subtype>`, `prose` (neither marker), `no-stamp`,
   *  `no-fragment`, `other` (inbox.ts draftContractMissShape) or `malformed` (the parser threw, as on an unclosed fence). */
  contractMisses: Record<string, number>;
}

export interface DraftModelSpend { attempts: number; costUsd: number; tokens: number }

/** The model a receipt names (served, else routed, else requested), in the plain characters the beat parses. */
export function draftModelKey(receipt: DraftWorkerReceipt, deployment?: string): string {
  const name = receipt.servedModel ?? receipt.routedModel ?? receipt.model ?? deployment ?? receipt.provider ?? "";
  return name.replace(/[^A-Za-z0-9._/-]/g, "_").slice(0, 80) || "unknown";
}

/** Every token a receipt reports: input, output, cache reads and cache writes. */
function receiptTokens(receipt: DraftWorkerReceipt): number {
  const t = receipt.tokens;
  return [t.input, t.output, t.cacheRead, t.cacheCreation].reduce((sum, n) => sum + (Number.isFinite(n) && n > 0 ? n : 0), 0);
}

function spend(models: Record<string, DraftModelSpend>, model: string): DraftModelSpend {
  return models[model] ??= { attempts: 0, costUsd: 0, tokens: 0 };
}

export type DraftAccounts = Map<string, DraftAccount>;

function account(accounts: DraftAccounts, proposalId: string): DraftAccount {
  let found = accounts.get(proposalId);
  if (!found) {
    found = { attempts: 0, relints: 0, autofixed: 0, escalated: false, costUsd: 0, relintChecks: {}, models: {}, contractMisses: {} };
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

/** The cash ladder rungs one spawn ran before it fell through to another deployment. */
export interface DraftFallthrough { ran: boolean; costUsd: number; models?: Record<string, DraftModelSpend>; lastModel?: string }

export const draftFallthrough = (): DraftFallthrough => ({ ran: false, costUsd: 0, models: {} });

/** A rung that fell through still ran its request and spent its cost, which the spawn's own result omits. */
export function observeDraftFallback(fallthrough: DraftFallthrough, result: DraftWorkerReceipt, deployment?: string): void {
  if (draftWorkerRanNoRequest(result)) return;
  fallthrough.ran = true;
  const model = fallthrough.lastModel = draftModelKey(result, deployment);
  const used = spend(fallthrough.models ??= {}, model);
  used.tokens += receiptTokens(result);
  if (Number.isFinite(result.costUsd) && result.costUsd > 0) {
    fallthrough.costUsd += result.costUsd;
    used.costUsd += result.costUsd;
  }
}

/**
 * THE ONE PLACE AN ATTEMPT IS COUNTED: once per draft spawn, however the spawn ended (an answer, a cash-fit refusal
 * after a paid rung, a throw). A spawn is an attempt when any of its rungs ran a request; its cost is every rung's.
 * `attempt` numbers a ladder spawn (a rescue passes none), so a resumed attempt above 1 is never a first try.
 */
export function finalizeDraftAttempt(accounts: DraftAccounts, proposalId: string, attempt: number | undefined,
  fallthrough: DraftFallthrough | undefined, worker: DraftWorkerReceipt | undefined): void {
  const found = account(accounts, proposalId);
  if (attempt !== undefined) found.firstAttempt = Math.min(found.firstAttempt ?? attempt, attempt);
  const answered = worker !== undefined && !worker.notStarted && !draftWorkerRanNoRequest(worker);
  found.lastRan = answered || fallthrough?.ran === true;
  if (!found.lastRan) return;
  found.attempts++;
  found.costUsd += (fallthrough?.costUsd ?? 0) + (answered && Number.isFinite(worker.costUsd) ? worker.costUsd : 0);
  // The attempt belongs to the model that answered, else to the last rung that ran; each rung's cost and tokens to its own model.
  for (const [model, used] of Object.entries(fallthrough?.models ?? {})) {
    const into = spend(found.models, model);
    into.costUsd += used.costUsd;
    into.tokens += used.tokens;
  }
  const answeredBy = answered ? draftModelKey(worker) : fallthrough?.lastModel ?? "unknown";
  const into = spend(found.models, answeredBy);
  into.attempts++;
  if (answered) {
    if (Number.isFinite(worker.costUsd) && worker.costUsd > 0) into.costUsd += worker.costUsd;
    into.tokens += receiptTokens(worker);
  }
}

/** Folds one ledger row the draft rung wrote into its proposal's account. */
export function observeDraftAccount(accounts: DraftAccounts, step: string, extra?: Record<string, unknown>): void {
  const proposalId = extra?.proposal_id;
  if (typeof proposalId !== "string" || !proposalId) return;
  switch (step) {
    case "inbox.draft_relint":
      redraft(account(accounts, proposalId), extra);
      return;
    case "inbox.draft_autofixed":
      account(accounts, proposalId).autofixed++;
      return;
    case "inbox.draft_escalated": {
      const found = account(accounts, proposalId);
      found.escalated = true;
      // A rescue of a draft still dirty, or missing its fragment, after the bounded attempts is one more redraft. The rung
      // names checks only for a draft a request produced: after a spawn that ran none, the rescue is the first answer.
      if (Array.isArray(extra?.checks)) redraft(found, extra);
      return;
    }
  }
}

/** One answer from `model` that missed the fragment contract, in the way `shape` names (inbox.ts draftContractMissShape).
 *  A result that ran no request answered nothing, so it is no miss. */
export function missDraftContract(accounts: DraftAccounts, proposalId: string, result: DraftWorkerReceipt, model: string, shape: string): void {
  if (result.notStarted || draftWorkerRanNoRequest(result)) return;
  const key = `${model}:${shape}`;
  const found = account(accounts, proposalId);
  found.contractMisses[key] = (found.contractMisses[key] ?? 0) + 1;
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
    // Clean on the first request that ran: one attempt, kept clean. A resumed cash attempt above 1 answered an earlier
    // attempt's redraft, so it is never the first try. A rescue that was the only request is.
    first_try_clean: result === "clean" && found.attempts === 1 && (found.firstAttempt ?? 1) === 1,
    cost_usd: Math.round(found.costUsd * 1e6) / 1e6,
    relint_checks: found.relintChecks,
    unresolved_checks: unresolved,
    tokens: Object.values(found.models).reduce((sum, used) => sum + used.tokens, 0),
    model_attempts: Object.fromEntries(Object.entries(found.models).map(([m, used]) => [m, used.attempts])),
    model_cost_usd: Object.fromEntries(Object.entries(found.models).map(([m, used]) => [m, Math.round(used.costUsd * 1e6) / 1e6])),
    model_tokens: Object.fromEntries(Object.entries(found.models).map(([m, used]) => [m, used.tokens])),
    // Always present, so the beat can tell a row with no misses from a row written before misses were counted.
    contract_misses: found.contractMisses,
  };
}
