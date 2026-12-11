import { systemClock, type Clock } from "./clock.js";
import { readLedgerUnionRecords } from "./ledger-grep.js";
import { inboxDraftPrompt, runDraftRung, type DraftSpawn, type Proposal } from "./inbox.js";
import { cashDeploymentEndpoint, type Config } from "./config-schema.js";
import { redactAttemptStderr } from "./benchmark-run.js";
import { cashCapacityReadiness, hydrateCashCapacity, learnedCashLimit, OPENWEIGHT_MAX_COMPLETION_TOKENS, openWeightEstimatedTokens,
  OpenWeightTruncatedReplyError } from "./worker-provider.js";

/**
 * `rmd inbox-bakeoff` (W1-T4907) — the inbox-draft lead is chosen from MEASURED clean drafts per dollar, on the
 * same real proposals, never on a guess. The lead was picked on price twice (nano at 25% clean; gpt-6-luna failed the
 * fragment contract on 38 of 39 syntheses); this replays one fixed sample through every candidate via the PRODUCTION
 * draft path ({@link runDraftRung}: prompt, fragment parser, plan lint, bounded relint) so only the answering model
 * changes. It never changes routing — the operator reads the table and picks.
 *
 * Only the model-facing spawn is injected, so the counting is unit-testable with no paid call.
 */

export const BAKEOFF_CASH_RESERVED_STEP = "inbox.bakeoff_cash_reserved";

/** Missing or torn evidence cannot establish that this interrupted replay reserved nothing. */
export async function bakeoffHasNoCashReservation(stateDir: string, runId: string, since: string): Promise<boolean> {
  let complete = true;
  const markIncomplete = (): void => { complete = false; };
  const reservations = await readLedgerUnionRecords(stateDir, {
    step: BAKEOFF_CASH_RESERVED_STEP,
    since,
    where: (row) => row.run_id === runId,
    onUnreadDirectory: markIncomplete,
    onUnreadArchive: markIncomplete,
    onUnreadLive: markIncomplete,
    onMalformedRow: markIncomplete,
  });
  return complete && reservations.length === 0;
}

/** One lane under test. `pin` says how the spawn is pinned to it; the CLI turns that into spawn args. */
export interface BakeoffCandidate {
  id: string;
  label: string;
  /** cash is billed per token; subscription is capacity-billed, so its cost is notional and never ranked by. */
  billing: "cash" | "subscription";
  /** The deployment (cash) or Claude model (subscription) the spawn is pinned to. */
  model: string;
  /** Optional reasoning effort pinned alongside the model for this trial. */
  effort?: string;
  /** Capability mount used when the deployment is outside the inbox's ordinary row. */
  mountModel?: string;
  /** false ⇒ the candidate is spawned with an EMPTY tool surface (reasoning allowed, no tool forcing). */
  tools: boolean;
}

export const BAKEOFF_CANDIDATES: readonly BakeoffCandidate[] = [
  { id: "cash-gpt-5-nano", label: "cash gpt-5-nano", billing: "cash", model: "gpt-5-nano", tools: true },
  { id: "cash-gpt-oss-120b", label: "cash gpt-oss-120b", billing: "cash", model: "gpt-oss-120b", tools: true },
  { id: "cash-gpt-6-luna-tools", label: "cash gpt-6-luna (tools)", billing: "cash", model: "gpt-6-luna", tools: true },
  { id: "cash-gpt-6-luna-notools", label: "cash gpt-6-luna (no tools)", billing: "cash", model: "gpt-6-luna", tools: false },
  { id: "cash-gpt-6.1-terra-low", label: "cash gpt-6.1-terra (low)", billing: "cash", model: "gpt-6.1-terra", mountModel: "sonnet", effort: "low", tools: true },
  { id: "cash-gpt-6.1-terra-medium", label: "cash gpt-6.1-terra (medium)", billing: "cash", model: "gpt-6.1-terra", mountModel: "sonnet", effort: "medium", tools: true },
  { id: "cash-gpt-6.1-terra-high", label: "cash gpt-6.1-terra (high)", billing: "cash", model: "gpt-6.1-terra", mountModel: "sonnet", effort: "high", tools: true },
  { id: "cash-gpt-6.2-sol-low", label: "cash gpt-6.2-sol (low)", billing: "cash", model: "gpt-6.2-sol", mountModel: "sonnet", effort: "low", tools: true },
  { id: "cash-gpt-6.2-sol-medium", label: "cash gpt-6.2-sol (medium)", billing: "cash", model: "gpt-6.2-sol", mountModel: "sonnet", effort: "medium", tools: true },
  { id: "cash-gpt-6.2-sol-high", label: "cash gpt-6.2-sol (high)", billing: "cash", model: "gpt-6.2-sol", mountModel: "sonnet", effort: "high", tools: true },
  { id: "subscription-claude-sonnet-5-5", label: "subscription claude-sonnet-5-5", billing: "subscription", model: "claude-sonnet-5-5", tools: true },
];

/** One candidate's measured row. Counts, never worker content. */
export interface BakeoffRow {
  candidate: string;
  label: string;
  billing: BakeoffCandidate["billing"];
  proposals: number;
  /** Proposals whose output parsed into a fragment + stamp (clean or not). A prose reply is NEVER one of these. */
  drafted: number;
  /** Drafted proposals whose fragment passed the plan lint after the bounded relint loop. */
  clean: number;
  /** Proposals whose output missed the fragment contract (no markers, half a marker pair, or no output). */
  contractErrors: number;
  truncated: number;
  status?: "capacity_shortfall" | "partial";
  /** The allowance that stopped a partial run, emitted by the production spawn wrapper. */
  refusal?: string;
  needTokens?: number;
  limitTokens?: number;
  /** Proposals that failed some other way (a spawn that threw, an account refusal). */
  otherErrors: number;
  syntheses: number;
  /** Usage-rated cash dollars. Older rows without cashHeldUsd may include reservations. */
  cashUsd: number;
  /** Cash reserved for requests whose usage is still unknown. Excluded from cashUsd. */
  cashHeldUsd?: number;
  notionalUsd: number;
  wallMs: number;
  /** Lint-clean drafts per cash dollar; null when spend is zero or has unresolved holds. */
  cleanPerDollar: number | null;
  /** W1-T15829: the FIRST redacted sample of each error class this arm hit, so a 0/8 arm can be read from the ledger.
   *  Absent when the arm hit no draft error. */
  errorSamples?: Partial<Record<BakeoffErrorClass, BakeoffErrorSample>>;
  /** W1-T15829: summed input/output tokens of the synthesized calls; absent when none of them carried tokens. */
  synthesisTokens?: { input: number; output: number };
}

export type BakeoffErrorClass = "contract" | "other" | "truncated" | "usage-refused";

/** One error's redacted sample: the proposal, the worker subtype when known, and its text cut to {@link BAKEOFF_ERROR_SAMPLE_CHARS}. */
export interface BakeoffErrorSample {
  proposalId?: string;
  subtype?: string;
  text: string;
}

/** PRIMARY CONTROL (W1-T15829): the longest redacted error text one `errorSamples` entry keeps. */
export const BAKEOFF_ERROR_SAMPLE_CHARS = 300;

export interface InboxBakeoffPorts {
  proposals: readonly Proposal[];
  planText: string;
  candidates?: readonly BakeoffCandidate[];
  /** The ONE paid seam: a draft spawn pinned to `candidate`. */
  spawnFor: (candidate: BakeoffCandidate) => DraftSpawn;
  /** Receives one `inbox.bakeoff` row per candidate — the only ledger writes this makes. */
  log: (step: string, extra?: Record<string, unknown>) => void;
  clock?: Clock;
  runId?: string;
  /** Endpoint-resolved learned limit; omission leaves an unlearned deployment eligible. */
  learnedLimit?: (model: string) => number | undefined;
  /** The production rung's kill switches, so a replay drafts as production does: `state/DRAFT_AUTOFIX_OFF` and
   *  `state/DRAFT_RETRY_FULL_INDEX`. */
  draftAutofix?: boolean;
  retryFullIndex?: boolean;
}

/** The production `learnedLimit` port: each deployment's per-minute limit as its own endpoint last reported it
 *  (W1-T10856's state file), so a capacity-short arm is skipped before it spends. */
export function learnedBakeoffLimit(config: Pick<Config, "root" | "workerProviders">): (model: string) => number | undefined {
  hydrateCashCapacity(config);
  return (model) => learnedCashLimit(model, cashDeploymentEndpoint(config, model));
}

type Captured = { step: string; extra: Record<string, unknown> };

/** A parse failure carries the marker counts `runDraftRung` logs; a thrown spawn or a refusal does not / says so. */
function isContractError(extra: Record<string, unknown>): boolean {
  return typeof extra.fragments === "number" && typeof extra.stamps === "number" && extra.usage_refused !== true;
}

function errorClassOf(step: string, extra: Record<string, unknown>): BakeoffErrorClass {
  if (step === "inbox.draft_truncated") return "truncated";
  if (extra.usage_refused === true) return "usage-refused";
  return isContractError(extra) ? "contract" : "other";
}

/** The sample an error row yields: redacted BEFORE it is cut, so a secret is never sliced into an unmatched fragment. */
function errorSampleOf(extra: Record<string, unknown>): BakeoffErrorSample {
  const parts = [extra.error, extra.stderr].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  return {
    ...(typeof extra.proposal_id === "string" ? { proposalId: extra.proposal_id } : {}),
    ...(typeof extra.subtype === "string" ? { subtype: extra.subtype } : {}),
    text: redactAttemptStderr(parts.join(" | ")).slice(0, BAKEOFF_ERROR_SAMPLE_CHARS),
  };
}

function finiteTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function scoreCandidate(
  candidate: BakeoffCandidate,
  proposals: number,
  captured: readonly Captured[],
  wallMs: number,
  cashAccounting?: { meteredUsd: number; heldUsd: number },
): BakeoffRow {
  let drafted = 0;
  let clean = 0;
  let contractErrors = 0;
  let truncated = 0;
  let otherErrors = 0;
  let syntheses = 0;
  let usd = 0;
  const errorSamples: Partial<Record<BakeoffErrorClass, BakeoffErrorSample>> = {};
  let tokens: { input: number; output: number } | undefined;
  for (const { step, extra } of captured) {
    if (step === "inbox.drafted") {
      drafted++;
      if (extra.lint_clean === true) clean++;
    } else if (step === "inbox.draft_truncated") {
      truncated++;
    } else if (step === "inbox.draft_error") {
      if (isContractError(extra)) contractErrors++;
      else otherErrors++;
    } else if (step === "inbox.draft_synthesized") {
      syntheses++;
      if (typeof extra.cost_usd === "number" && Number.isFinite(extra.cost_usd)) usd += extra.cost_usd;
      const used = extra.tokens as { input?: unknown; output?: unknown } | null | undefined;
      const input = finiteTokens(used?.input);
      const output = finiteTokens(used?.output);
      if (input !== undefined || output !== undefined) {
        tokens ??= { input: 0, output: 0 };
        tokens.input += input ?? 0;
        tokens.output += output ?? 0;
      }
    }
    if (step === "inbox.draft_error" || step === "inbox.draft_truncated") {
      const errorClass = errorClassOf(step, extra);
      errorSamples[errorClass] ??= errorSampleOf(extra);
    }
  }
  const cash = candidate.billing === "cash";
  const cashUsd = cash ? cashAccounting?.meteredUsd ?? usd : 0;
  const cashHeldUsd = cashAccounting?.heldUsd ?? 0;
  return {
    candidate: candidate.id,
    label: candidate.label,
    billing: candidate.billing,
    proposals,
    drafted,
    clean,
    contractErrors,
    truncated,
    otherErrors,
    syntheses,
    cashUsd,
    ...(cashAccounting ? { cashHeldUsd } : {}),
    notionalUsd: cash ? 0 : usd,
    wallMs,
    cleanPerDollar: cash && cashUsd > 0 && cashHeldUsd === 0 ? clean / cashUsd : null,
    ...(Object.keys(errorSamples).length > 0 ? { errorSamples } : {}),
    ...(tokens ? { synthesisTokens: tokens } : {}),
  };
}

/** Replay the same proposals through every candidate, one candidate at a time, and log one row each. */
export async function runInboxBakeoff(deps: InboxBakeoffPorts): Promise<BakeoffRow[]> {
  const clock = deps.clock ?? systemClock;
  const now = (): number => clock.now();
  const runId = deps.runId ?? `BAKEOFF-${now()}`;
  const rows: BakeoffRow[] = [];
  const needTokens = Math.max(0, ...deps.proposals.map((proposal) =>
    openWeightEstimatedTokens(Buffer.byteLength(inboxDraftPrompt(proposal, deps.planText, runId), "utf8")) + OPENWEIGHT_MAX_COMPLETION_TOKENS));
  for (const candidate of deps.candidates ?? BAKEOFF_CANDIDATES) {
    const readiness = cashCapacityReadiness(candidate.billing === "cash" ? deps.learnedLimit?.(candidate.model) : undefined, needTokens);
    if (readiness.state === "shortfall") {
      const row: BakeoffRow = { ...scoreCandidate(candidate, deps.proposals.length, [], 0),
        status: "capacity_shortfall", needTokens, limitTokens: readiness.limitTokens };
      deps.log("inbox.bakeoff", { ...row, run_id: runId });
      rows.push(row);
      continue;
    }
    const captured: Captured[] = [];
    const cashAccounting = candidate.billing === "cash" ? { meteredUsd: 0, heldUsd: 0 } : undefined;
    const truncated = new Set<string>();
    const lastWorker = new Map<string, { subtype: unknown; stderr: unknown }>();
    // Explicit default overrides the inbox mount's inherited effort; Chat Completions omits it.
    const spawn = deps.spawnFor(candidate.billing === "cash" && candidate.effort === undefined
      ? { ...candidate, effort: "default" } : candidate);
    const started = now();
    await runDraftRung(
      [...deps.proposals],
      deps.planText,
      { spawn: async (proposal, prompt, context) => {
        try {
          const worker = await spawn(proposal, prompt, context);
          // `inbox.draft_error` names neither the worker's subtype nor its stderr; keep them for the row's sample.
          lastWorker.set(proposal.id, { subtype: worker.subtype, stderr: worker.stderr });
          if (cashAccounting && !worker.notStarted && Number.isFinite(worker.costUsd) && worker.costUsd >= 0) {
            // A cash worker's costUsd includes its unresolved allowance. Separate each worker's hold
            // before summing so a large hold cannot obscure another worker's small receipt.
            const held = worker.budgetHeldUsd ?? 0;
            const unresolved = Number.isFinite(held) && held >= 0 && held <= worker.costUsd ? held : worker.costUsd;
            cashAccounting.meteredUsd += worker.costUsd - unresolved;
            cashAccounting.heldUsd += unresolved;
          }
          if (worker.isError && worker.subtype === "openweight_error" &&
            worker.stderr.startsWith("openweight reply was TRUNCATED by the completion budget (finish_reason=")) {
            truncated.add(proposal.id);
            return { ...worker, text: "", blocks: [] };
          }
          return worker;
        } catch (error) {
          if (error instanceof OpenWeightTruncatedReplyError) truncated.add(proposal.id);
          throw error;
        }
      }, log: (step, extra = {}) => void captured.push({
        step: step === "inbox.draft_error" && truncated.has(String(extra.proposal_id)) ? "inbox.draft_truncated" : step,
        extra: step === "inbox.draft_error" ? { ...lastWorker.get(String(extra.proposal_id)), ...extra } : extra,
      }),
      ...(deps.draftAutofix === undefined ? {} : { draftAutofix: deps.draftAutofix }),
      ...(deps.retryFullIndex === undefined ? {} : { retryFullIndex: deps.retryFullIndex }) },
      runId,
    );
    const row = scoreCandidate(candidate, deps.proposals.length, captured, now() - started, cashAccounting);
    deps.log("inbox.bakeoff", { ...row, run_id: runId });
    rows.push(row);
  }
  return rows;
}

/** Only fully accounted cash rows compete on clean drafts per dollar. */
export function rankBakeoff(rows: readonly BakeoffRow[]): { cash: BakeoffRow[]; held: BakeoffRow[]; subscription: BakeoffRow[] } {
  const cashRows = rows.filter((r) => r.billing === "cash" && r.status !== "capacity_shortfall");
  const cash = cashRows.filter((r) => (r.cashHeldUsd ?? 0) === 0)
    .sort((a, b) => (b.cleanPerDollar ?? -1) - (a.cleanPerDollar ?? -1) || b.clean - a.clean);
  return { cash, held: cashRows.filter((r) => (r.cashHeldUsd ?? 0) > 0),
    subscription: rows.filter((r) => r.billing === "subscription" && r.status !== "capacity_shortfall") };
}

export function renderBakeoff(rows: readonly BakeoffRow[]): string {
  const { cash, held, subscription } = rankBakeoff(rows);
  const line = (r: BakeoffRow, rank: string, cost: string): string =>
    `| ${rank} | ${r.label} | ${r.drafted}/${r.proposals} | ${r.clean}/${r.proposals} | ${r.contractErrors} | ${r.truncated} | ${r.syntheses} | ${cost} | ${(r.wallMs / 60000).toFixed(1)} min | ${r.cleanPerDollar === null ? "n/a" : r.cleanPerDollar.toFixed(1)} |`;
  return [
    "| rank | candidate | drafted | lint-clean | contract errors | truncated | syntheses | cost | wall | clean/$ |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...cash.map((r, i) => line(r, String(i + 1), `$${r.cashUsd.toFixed(3)}`)),
    ...held.map((r) => line(r, "—", `$${r.cashUsd.toFixed(3)} metered + $${(r.cashHeldUsd ?? 0).toFixed(3)} held`)),
    ...subscription.map((r) => line(r, "—", `$${r.notionalUsd.toFixed(2)} notional (subscription)`)),
    ...rows.filter((r) => r.status === "capacity_shortfall").map((r) =>
      `not run: ${r.label} — capacity_shortfall (need ${r.needTokens} tokens; learned limit ${r.limitTokens})`),
  ].join("\n");
}
