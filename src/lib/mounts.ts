import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { canonicalWorkerProviderId, isWorkerProviderId, WORKER_PROVIDER_IDS, type WorkerProviderId } from "./config.js";
import { DEFAULT_TASK_CLASS, DESIGN_TASK_CLASS } from "./task-class.js";

/**
 * .remudero/mounts.yaml loader + validator (mount-routing v0, MASTER-PLAN §9;
 * W1-T167 added the `class` axis).
 *
 * A DETERMINISTIC policy table (no per-call LLM judgment): keyed by
 * (task_type × risk × class) → a {@link Mount}. This module only READS,
 * VALIDATES, and RESOLVES; it never writes the table (routing changes ship as
 * golden-gated PRs, §9). v0 is a static table.
 *
 * ── The class axis (W1-T167) ────────────────────────────────────────────────
 * A flat sonnet/high mount for every task, regardless of shape, prices a
 * docs-only edit the same as a risk:high src change (the $12 W1-T115 run).
 * Every `routes.<type>.<risk>` cell is now itself a mapping of CLASS →
 * {@link Mount} — `class` comes from {@link import("./task-class.js").deriveTaskClass}
 * (a task's declared `files` globs, e.g. `docs` / `plan-lint` / the universal
 * `src` default) — so a cheaper mount for docs/plan-lint work is a DATA edit to
 * this file, never a code branch. Every risk cell MUST define a
 * `src` row (checked at load, {@link parseRiskCell}): it is the fallback
 * {@link resolveMountForClass} takes — LOUDLY, the caller ledgers it — when the
 * task's derived class has no row of its own (e.g. a risk:high docs task, which
 * this table deliberately leaves unmapped so it never silently rides a
 * cheapened mount at a risk band that warrants the full one).
 *
 * ── The Tier Invariant (G-17) ────────────────────────────────────────────────
 * The Architect (main agent) ALWAYS rides a higher-thinking mount than the
 * coding agents. Enforced here as TWO ANDed conditions, exactly per §9:
 *
 *     architect.tier  >  max(worker.tier)     — STRICT model-tier dominance
 *     architect.effort ≥ thinking_default      — floor: high (plan authorship)
 *
 * A table that violates it is REJECTED at load (a {@link TierInvariantError}).
 * This is a CONFIG-validation rule, not a runtime judgment: the flywheel may
 * lower workers freely but a proposal that lowers the Architect to or below the
 * worker ceiling can never load. The invariant is RELATIVE — the model-tier and
 * effort orderings are DATA in the file (`tiers`/`efforts`), read as such rather
 * than hardcoded, since the lineup shifts.
 *
 * ── The judge extension (Layer 2, W1-T21 — MASTER-PLAN §4B) ────────────────────
 * The flight judge is a second, SEPARATE entity subject to the SAME shape of
 * invariant: `judge.tier > max(worker.tier)` — it must ride strictly above
 * every worker it may be asked to supervise, so it can never be talked into
 * agreement by a worker riding its own tier or higher. A table with a `judge`
 * mount that fails this is REJECTED at load, same as the Architect's check. The synthesis rungs
 * (W1-T2559 — retro/triage/inbox_draft) get their OWN `synthesis:` mount instead (config.ts's
 * `synthesisModel`/`synthesisEffort`): they ship no code, so the Tier Invariant does not bind
 * them, but each row is still REQUIRED and validated.
 *
 * ── The capability axis (W1-T2573) ──────────────────────────────────────────────
 * `tiers` above ranks CLAUDE model names — the vocabulary every `routes`/`architect`/`judge`
 * mount is written in. The OPTIONAL `capabilities` block is the provider-neutral axis a SECOND
 * vendor's adapter (e.g. `codexTierForRequestedModel` in worker-provider.ts) resolves a
 * requested Claude model + effort INTO, so cross-provider routing is a TABLE LOOKUP, never a
 * substring match on the Claude model name, and effort survives the crossing because the lookup
 * is keyed on (capability, effort). See {@link CapabilityLadder}. When declared, the Tier
 * Invariant is ALSO enforced on capability rank ({@link capabilityRank}) — purely additive to
 * the `tiers`-based check above, so a table that omits `capabilities` validates unchanged.
 */

/** Base error for any structural or semantic mounts.yaml violation. */
export class MountsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MountsError";
  }
}

/**
 * The mounts table is ABSENT: the read failed with a confirmed ENOENT. A target with no runner
 * configuration is a named, recoverable state, never misreported as malformed YAML. Every other
 * read or parse failure stays a plain {@link MountsError}, so each existing catch is unchanged.
 */
export class MountsMissingError extends MountsError {
  constructor(readonly path: string) {
    super(`runner configuration is missing: no mounts table at ${path}`);
    this.name = "MountsMissingError";
  }
}

/** The Tier Invariant (G-17) was violated. A subtype so callers/tests assert it. */
export class TierInvariantError extends MountsError {
  constructor(message: string) {
    super(message);
    this.name = "TierInvariantError";
  }
}

/** One mount: the model, effort, and resource budgets a run rides. */
export interface Mount {
  /** Model name — MUST be a key of {@link Mounts.tiers}. */
  model: string;
  /** Reasoning effort — MUST be a key of {@link Mounts.efforts}. */
  effort: string;
  /** Max agent turns before the runaway backstop trips. */
  maxTurns: number;
  /** Context budget (tokens) this mount plans against. */
  contextBudget: number;
  provider?: WorkerProviderId;
  /**
   * the model this seat falls back to when its ordinary provider has NO readable
   * headroom. Parsed from `squeeze_model`. SUBSCRIPTION FIRST, ALWAYS -- this is never preferred,
   * never cheaper-first, and never consulted while the primary can run; it exists so a maxed
   * subscription leaves the seat filled instead of empty.
   *
   * Held to the SAME Tier Invariant as `model`: a squeeze must not silently demote a seat below
   * the workers it supervises, which would be a worse outcome than stalling.
   */
}

/** W1-T11075: a cash deployment that answers the same judgement in shadow. Its verdict is ledgered beside the
 *  primary's and never acted on. */
export interface CashShadowArm {
  provider: "cash";
  /** The cash deployment id the shadow call is pinned to, e.g. `DeepSeek-V4-Flash`. */
  deployment: string;
  /** Reasoning effort for the shadow call; absent = thinking off (`default`). */
  effort?: string;
}

/** W1-T12417: a decision model (a `decision_models` row) that answers the judge's fixed options in shadow, in one
 *  request. `deployment` is the decision model's own deployment, so a reader that names an arm's deployment reads both kinds. */
export interface DecisionShadowArm {
  provider: "decisions";
  deployment: string;
  candidate: DecisionCandidate;
}

/** W1-T12422: `shadow: auto`. Each shadowed call draws one member of the role's pool (judge-shadow.ts): every decision
 *  model and every ready cash deployment whose judge replay passed. `deployment` names no deployment; it reads `auto`. */
export interface AutoShadowArm {
  provider: "auto";
  deployment: "auto";
  /** W1-T14841: the arm asked when the role's pool has no member: the row's `shadow_fallback`, a cash deployment id or a
   *  decision_models row, beside `shadow: auto`. It keeps the row one flow map with at most one nested mapping. */
  fallback?: CashShadowArm | DecisionShadowArm;
  /** W1-T15904: the pool members this role never draws: the row's `shadow_exclude`, a flow sequence of decision_models row names
   *  or cash deployment ids, beside `shadow: auto`. A member the measured record shows does not fit the role is left out
   *  of that role's draws only; every other role's pool keeps it. */
  exclude?: readonly string[];
}

/** W1-T12417: what a role's `shadow:` names: a cash deployment, or a decision model. W1-T12422: or its pool. */
export type JudgeShadowArm = CashShadowArm | DecisionShadowArm | AutoShadowArm;

/** W1-T12417: a tuned threshold, stored beside the model id and the model surface (W1-T12420) it was tuned on. It is
 *  read only for that pair: the least probability a top option needs before it counts as an answer. */
export interface JudgeThreshold {
  model: string;
  surface: "text" | "decisions";
  value: number;
}

/** W1-T12417: a decision model that answers a judge's fixed options as the judge's primary. Its answer counts only when
 *  the top option clears `threshold`, which names this model's deployment on the `decisions` surface; the judge
 *  that ran before it answers whenever it does not. The config gardener writes this entry. */
export interface JudgePrimary {
  arm: DecisionShadowArm;
  threshold?: JudgeThreshold;
}

/** A judge's own mount row: a {@link Mount} plus an optional shadow arm and threshold. */
export interface JudgeMount extends Mount {
  shadow?: JudgeShadowArm;
  threshold?: JudgeThreshold;
}

/** W1-T12417: the fixed-option judges with no mount row of their own. Each may name a shadow under `judge_shadows`. */
export const JUDGE_SHADOW_ONLY_ROLES = ["refresh-value", "quiet-worker-watchdog", "head-rehome", "typed-judgment"] as const;
export type JudgeShadowOnlyRole = (typeof JUDGE_SHADOW_ONLY_ROLES)[number];

/** The three synthesis rungs (W1-T2559), exempt from the Tier Invariant — see this file's header. */
export const SYNTHESIS_ROLES = ["retro", "triage", "inbox_draft"] as const;
export type SynthesisRole = (typeof SYNTHESIS_ROLES)[number];

/** Convert a supported concrete Claude model id to the label used by Anthropic status updates. */
export function claudeModelDisplayName(model: string): string | undefined {
  const match = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(model);
  if (!match) return undefined;
  const family = match[1][0].toUpperCase() + match[1].slice(1);
  return `${family} ${match[2]}${match[3] ? `.${match[3]}` : ""}`;
}

/**
 * Provider-neutral capability axis (W1-T2573). `tiers` above ranks CLAUDE model names — the
 * vocabulary every mount in `routes` is written in (Claude is canonical). `capabilities` is the
 * axis a SECOND vendor's adapter (e.g. Codex) resolves a requested Claude model INTO, so that
 * cross-provider routing is a TABLE LOOKUP, never a substring match on the Claude model name:
 *   - `ladder`: capability name -> rank, provider-agnostic, the same shape as `tiers`.
 *   - `claude`: Claude model name -> capability. Every `tiers` key MUST resolve here when this
 *     block is present (checked at load), so any mount that already validated against `tiers`
 *     also resolves a capability.
 *   - `claudeCandidates`: capability -> ordered concrete Claude model ids. Aliases start at the
 *     `claudeAliasLead` entry (the first, when none is named); explicit concrete pins start at their own entry and
 *     can never be upgraded.
 *   - `codex`: capability -> effort -> ordered (most-preferred-first) Codex candidate models.
 *     Keyed on (capability, effort) so effort genuinely crosses the provider boundary instead of
 *     being dropped: a `sonnet/high` mount and a `sonnet/medium` mount can resolve different
 *     candidate rows.
 * OPTIONAL at the top level — a table that omits `capabilities` entirely validates exactly as it
 * did before this axis existed (every other fixture in the suite that predates W1-T2573 stays
 * green); the axis only governs cross-provider routing once an operator opts in by declaring it.
 * `.remudero/mounts.yaml` itself always declares it.
 */
export interface CapabilityLadder {
  /** capability name -> rank (higher = more capable). */
  ladder: Record<string, number>;
  /** Claude model name -> capability; every `tiers` key must appear. */
  claude: Record<string, string>;
  /**
   * capability -> ordered concrete Claude candidates, most capable first.
   *
   * Optional only for callers that construct a CapabilityLadder literal directly. The mounts
   * loader always validates and populates this field whenever `capabilities` is declared.
   */
  claudeCandidates?: Record<string, string[]>;
  /** capability -> the candidate its aliases start at. A candidate ahead of the lead is served only by its exact id. */
  claudeAliasLead?: Record<string, string>;
  /** capability -> effort -> ordered provider candidate model ids. */
  codex: Record<string, Record<string, string[]>>;
  /** The cash (non-subscription) ladder (W1-T3546/W1-T3607) — canonical field. */
  cash?: Record<string, Record<string, string[]>>;
  /** DEPRECATED (W1-T3607): pre-rename spelling of {@link cash}, mirrored by {@link parseCapabilities}
   *  so a caller reading this field directly (bypassing the loader) still resolves the same table. */
  openweight?: Record<string, Record<string, string[]>>;
  /**
   * capability -> the subscription provider that capability PREFERS in the auction. The auction
   * otherwise splits by headroom alone; a preferred provider is taken whenever it has headroom
   * and the auction decides only when it does not. Applies only while the operator's own policy is
   * `automatic`. Absent means every capability is a pure headroom auction.
   */
  providerPreference?: Record<string, "claude" | "codex">;
  /**
   * W1-T12172: worker role -> the subscription provider that role PREFERS in the auction. It is applied before
   * {@link providerPreference}, and under the same conditions: only while the operator's own policy is `automatic`,
   * and only while the preferred provider has headroom. Absent means no role has a preference.
   */
  rolePreference?: Partial<Record<RoutingRole, "claude" | "codex">>;
  /** W1-T20385: capability -> the share of its builds that leave {@link providerPreference} for the headroom auction. */
  preferenceCohort?: Record<string, PreferenceCohort>;
  /** Capabilities that run ONLY on a subscription: never cash, never API-key billing. */
  subscriptionOnly?: string[];
}

/** W1-T20385: a fixed sample of builds whose capability preference stands aside while the other subscription has room to spare. */
export interface PreferenceCohort {
  /** Names the sample: a new id draws new tasks. */
  id: string;
  /** The share of tasks in the sample, from 0 (none) to 1. */
  share: number;
  /** What the other subscription must have left in every window, in percent, so that its reviews keep their room. */
  reviewReservePercent: number;
}

/** W1-T12172: the worker roles the router can tell apart at a spawn. A role outside this list cannot hold a preference. */
const ROUTING_ROLES = ["reviewer"] as const;
export type RoutingRole = (typeof ROUTING_ROLES)[number];

export function resolveClaudeModelAlias(model: string, capabilities: CapabilityLadder | undefined): string {
  if (model.includes("-") || !capabilities) return model;
  const candidates = capabilities.claudeCandidates ?? {};
  if (Object.values(candidates).some((models) => models.includes(model))) return model;
  return claudeCandidatesFrom(model, capabilities)[0] ?? model;
}

/** The ordered candidates a request may use: an exact id starts at itself, an alias at its capability's lead. */
export function claudeCandidatesFrom(model: string, capabilities: CapabilityLadder | undefined): string[] {
  const capability = capabilities?.claude[model];
  const candidates = (capability ? capabilities?.claudeCandidates?.[capability] : undefined) ?? [];
  const exact = candidates.indexOf(model);
  return candidates.slice(exact >= 0 ? exact : Math.max(0, candidates.indexOf(claudeAliasLeadOf(capabilities, capability) ?? "")));
}

/** The concrete model a capability's aliases name today. */
export function claudeAliasLeadOf(capabilities: CapabilityLadder | undefined, capability: string | undefined): string | undefined {
  if (!capability) return undefined;
  return capabilities?.claudeAliasLead?.[capability] ?? capabilities?.claudeCandidates?.[capability]?.[0];
}

/** The whole parsed, validated routing table. */
export interface Mounts {
  /** Model-tier ordering; higher rank = higher-thinking mount (config-maintained). */
  tiers: Record<string, number>;
  /** Effort ordering; higher rank = more thinking effort. */
  efforts: Record<string, number>;
  /** The provider-neutral capability axis (W1-T2573) — see {@link CapabilityLadder}. Absent when
   *  the table declares no `capabilities` block (backward compatible). */
  capabilities?: CapabilityLadder;
  /** The Architect (main agent) mount — strictly above every worker below. */
  architect: Mount;
  /** The Layer-2 flight-judge mount (W1-T21) — strictly above every worker below. */
  judge: Mount;
  /** OPTIONAL (W1-T3614) — the escalation judge's own mount, so that zero-tool lane can carry a `provider`; absent = {@link resolveRiskJudgeMount}'s cell. NOT `judge`, which G-17 binds. */
  escalation_judge?: Mount;
  /** OPTIONAL — same shape and reason as {@link Mounts.escalation_judge}, for the verify-human judge and (below) the machine-filing judge. */
  verify_human_judge?: JudgeMount;
  machine_filing_judge?: Mount;
  /** OPTIONAL (W1-T19179) — the second opinion on a standing safety stop; its provider is chosen by the first judge's company. */
  risk_second_opinion?: Mount;
  /** OPTIONAL (W1-T11075) — the ci judge's and the fix-progress judge's own rows. Each may name a `provider`
   *  and a cash `shadow` arm; absent = the risk judge's provider-less cell. */
  ci_judge?: JudgeMount;
  fix_progress_judge?: JudgeMount;
  /** OPTIONAL (W1-T12187) — the risk judge's and the decision summary's own rows, of the same shape; absent = the
   *  risk judge's provider-less cell. */
  risk_judge?: JudgeMount;
  feedback_summary?: JudgeMount;
  /** OPTIONAL — a task's last attempt after the worker tier failed it; must stay below the Architect. */
  step_up?: Mount;
  synthesis: Record<SynthesisRole, Mount>; // the three synthesis rungs' OWN mounts (W1-T2559) — never the Architect's; REQUIRED
  /** Worker routing: task_type → risk band → class (W1-T167) → mount. Every
   *  risk band carries at least a {@link DEFAULT_TASK_CLASS} row. */
  routes: Record<string, Record<string, Record<string, Mount>>>;
  /** OPTIONAL (W1-T12416) — the decision models a shadow may ask, by candidate name. */
  decision_models?: Record<string, DecisionCandidate>;
  /** OPTIONAL (W1-T12417) — the shadow of each fixed-option judge that has no mount row of its own. */
  judge_shadows?: Partial<Record<JudgeShadowOnlyRole, JudgeShadowArm>>;
  /** OPTIONAL (W1-T12417) — a `judge_shadows` entry written as `{ primary: <decision model>, threshold: {...} }` makes
   *  that decision model the judge's primary, with the judge's own spawn as the fallback. */
  judge_primaries?: Partial<Record<JudgeShadowOnlyRole, JudgePrimary>>;
}

/** The two request shapes a decision model answers in (W1-T12416). */
export const DECISION_MODEL_SHAPES = ["openai-decisions", "microsoft-systemone"] as const;
export type DecisionModelShape = (typeof DECISION_MODEL_SHAPES)[number];

/** One `decision_models` row. The endpoint is config the daemon already has: the default cash
 *  endpoint and key, or the endpoint and key env of one named `cashDeploymentEndpoints` entry. */
export interface DecisionCandidate {
  name: string;
  deployment: string;
  shape: DecisionModelShape;
  endpoint: { source: "cash-default" } | { source: "cash-entry"; entry: string };
  price: { inputUsdPerMillion: number; outputUsdPerMillion: number; readAt: string; source: string };
  /** W1-T15906: the most input tokens the model takes, when its row declares `context_tokens`. A shadow request it
   *  cannot hold goes to a member that can (judge-shadow.ts); nothing is ever cut to fit. */
  contextTokens?: number;
}

function parseDecisionModels(raw: unknown): Record<string, DecisionCandidate> {
  if (!isObject(raw)) throw new MountsError("'decision_models' must be a mapping of candidate name → row.");
  const rows: Record<string, DecisionCandidate> = {};
  for (const [name, row] of Object.entries(raw)) {
    const where = `decision_models.${name}`;
    if (!isObject(row)) throw new MountsError(`'${where}' must be a mapping.`);
    const text = (field: string): string => {
      const value = row[field];
      if (typeof value !== "string" || value.trim() === "") throw new MountsError(`'${where}.${field}' must be a non-empty string.`);
      return value;
    };
    const rate = (field: string): number => {
      const value = row[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new MountsError(`'${where}.${field}' must be a dollar figure of 0 or more.`);
      return value;
    };
    const shape = text("shape");
    if (!(DECISION_MODEL_SHAPES as readonly string[]).includes(shape)) {
      throw new MountsError(`'${where}.shape' must be one of ${DECISION_MODEL_SHAPES.join(", ")}, got '${shape}'.`);
    }
    const endpoint = row.endpoint;
    let parsedEndpoint: DecisionCandidate["endpoint"];
    if (endpoint === "cash-default") parsedEndpoint = { source: "cash-default" };
    else if (isObject(endpoint) && Object.keys(endpoint).length === 1 && typeof endpoint["cash-entry"] === "string" && endpoint["cash-entry"] !== "") {
      parsedEndpoint = { source: "cash-entry", entry: endpoint["cash-entry"] };
    } else throw new MountsError(`'${where}.endpoint' must be cash-default or { cash-entry: <cashDeploymentEndpoints key> }.`);
    const readAt = text("read_at");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(readAt)) throw new MountsError(`'${where}.read_at' must be a YYYY-MM-DD date.`);
    const context = row.context_tokens;
    if (context !== undefined && (typeof context !== "number" || !Number.isSafeInteger(context) || context <= 0)) {
      throw new MountsError(`'${where}.context_tokens' must be a whole number of tokens above 0.`);
    }
    rows[name] = { name, deployment: text("deployment"), shape: shape as DecisionModelShape, endpoint: parsedEndpoint,
      price: { inputUsdPerMillion: rate("input_usd_per_million"), outputUsdPerMillion: rate("output_usd_per_million"), readAt, source: text("source") },
      ...(context === undefined ? {} : { contextTokens: context }) };
  }
  return rows;
}

const SHADOW_DEPLOYMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** W1-T12417: a `shadow:` value. A name is a `decision_models` row when one has that name, else a cash deployment id. */
function parseShadowArm(shadow: unknown, where: string, decisionModels: Record<string, DecisionCandidate> | undefined): JudgeShadowArm {
  if (shadow === "auto") return { provider: "auto", deployment: "auto" };
  if (typeof shadow === "string") {
    const candidate = decisionModels !== undefined && Object.hasOwn(decisionModels, shadow) ? decisionModels[shadow] : undefined;
    if (candidate !== undefined) return { provider: "decisions", deployment: candidate.deployment, candidate };
    if (!SHADOW_DEPLOYMENT_ID.test(shadow)) {
      throw new MountsError(`mount ${where}: 'shadow' must name a decision_models row or a cash deployment id, got ${JSON.stringify(shadow)}.`);
    }
    return { provider: "cash", deployment: shadow };
  }
  if (!isObject(shadow)) throw new MountsError(`mount ${where}: 'shadow' must be a mapping with a cash 'deployment'.`);
  if (shadow.provider !== undefined && canonicalWorkerProviderId(String(shadow.provider)) !== "cash") {
    throw new MountsError(`mount ${where}: 'shadow.provider' must be cash, got ${JSON.stringify(shadow.provider)}.`);
  }
  if (typeof shadow.deployment !== "string" || !SHADOW_DEPLOYMENT_ID.test(shadow.deployment)) {
    throw new MountsError(`mount ${where}: 'shadow.deployment' must be a cash deployment id, got ${JSON.stringify(shadow.deployment)}.`);
  }
  if (shadow.effort !== undefined && (typeof shadow.effort !== "string" || shadow.effort.trim() === "")) {
    throw new MountsError(`mount ${where}: 'shadow.effort' must be a non-empty string.`);
  }
  return { provider: "cash", deployment: shadow.deployment, ...(shadow.effort === undefined ? {} : { effort: shadow.effort as string }) };
}

function parseThreshold(raw: unknown, where: string): JudgeThreshold {
  if (!isObject(raw) || typeof raw.model !== "string" || !SHADOW_DEPLOYMENT_ID.test(raw.model) || (raw.surface !== "text" && raw.surface !== "decisions") ||
    typeof raw.value !== "number" || !Number.isFinite(raw.value) || raw.value < 0 || raw.value > 1) {
    throw new MountsError(`mount ${where}: 'threshold' must be { model: <model id>, surface: text | decisions, value: <0 to 1> }.`);
  }
  return { model: raw.model, surface: raw.surface, value: raw.value };
}

/** W1-T11075: a judge row — {@link parseMount} plus its optional `shadow` arm (W1-T12417: or a decision model) and threshold. */
function parseJudgeMount(raw: unknown, where: string, tiers: Record<string, number>, efforts: Record<string, number>,
  decisionModels?: Record<string, DecisionCandidate>): JudgeMount {
  const mount: JudgeMount = parseMount(raw, where, tiers, efforts);
  const { shadow, shadow_fallback: shadowFallback, shadow_exclude: shadowExclude, threshold } = raw as Record<string, unknown>;
  let arm = shadow === undefined ? undefined : parseShadowArm(shadow, where, decisionModels);
  if (shadowFallback !== undefined) {
    if (arm?.provider !== "auto") throw new MountsError(`mount ${where}: 'shadow_fallback' is read only beside 'shadow: auto'.`);
    const fallback = parseShadowArm(shadowFallback, `${where}.shadow_fallback`, decisionModels);
    if (fallback.provider === "auto") throw new MountsError(`mount ${where}: 'shadow_fallback' must name a cash deployment or a decision model, not auto.`);
    arm = { ...arm, fallback };
  }
  if (shadowExclude !== undefined) {
    if (arm?.provider !== "auto") throw new MountsError(`mount ${where}: 'shadow_exclude' is read only beside 'shadow: auto'.`);
    if (!Array.isArray(shadowExclude) || shadowExclude.length === 0 ||
      !shadowExclude.every((name) => typeof name === "string" && SHADOW_DEPLOYMENT_ID.test(name))) {
      throw new MountsError(`mount ${where}: 'shadow_exclude' must be a non-empty list of decision_models row names or cash deployment ids.`);
    }
    arm = { ...arm, exclude: [...new Set(shadowExclude as string[])] };
  }
  return { ...mount, ...(arm === undefined ? {} : { shadow: arm }),
    ...(threshold === undefined ? {} : { threshold: parseThreshold(threshold, where) }) };
}

/** W1-T12417: a `judge_shadows` entry that makes a decision model the primary: `{ primary: <name>, threshold: {...} }`,
 *  the threshold naming that model's deployment and the `decisions` surface. */
function parseJudgePrimary(entry: Record<string, unknown>, where: string, decisionModels: Record<string, DecisionCandidate> | undefined): JudgePrimary {
  const { primary, threshold, ...rest } = entry;
  if (Object.keys(rest).length > 0 || typeof primary !== "string") {
    throw new MountsError(`mount ${where}: a mapping needs 'primary: <decision model>' and optionally 'threshold', got keys ${JSON.stringify(Object.keys(entry))}.`);
  }
  const arm = parseShadowArm(primary, where, decisionModels);
  if (arm.provider !== "decisions") throw new MountsError(`mount ${where}: 'primary' must name a decision_models row, got ${JSON.stringify(primary)}.`);
  if (threshold === undefined) return { arm };
  const parsed = parseThreshold(threshold, where);
  if (parsed.surface !== "decisions" || parsed.model !== arm.deployment) {
    throw new MountsError(`mount ${where}: 'threshold' must name the deployment ${arm.deployment} and the decisions surface of the primary.`);
  }
  return { arm, threshold: parsed };
}

/** W1-T12417: the `judge_shadows` section: role → shadow, or a `{ primary, threshold }` mapping, for the judges with
 *  no row of their own. */
function parseJudgeShadows(raw: unknown, decisionModels: Record<string, DecisionCandidate> | undefined):
  { shadows: Partial<Record<JudgeShadowOnlyRole, JudgeShadowArm>>; primaries: Partial<Record<JudgeShadowOnlyRole, JudgePrimary>> } {
  if (!isObject(raw)) throw new MountsError("'judge_shadows' must be a mapping of role → shadow.");
  const shadows: Partial<Record<JudgeShadowOnlyRole, JudgeShadowArm>> = {};
  const primaries: Partial<Record<JudgeShadowOnlyRole, JudgePrimary>> = {};
  for (const [role, shadow] of Object.entries(raw)) {
    if (!(JUDGE_SHADOW_ONLY_ROLES as readonly string[]).includes(role)) {
      throw new MountsError(`'judge_shadows.${role}' is not a judge without its own row (${JUDGE_SHADOW_ONLY_ROLES.join(", ")}).`);
    }
    if (isObject(shadow) && (shadow.primary !== undefined || shadow.threshold !== undefined)) {
      primaries[role as JudgeShadowOnlyRole] = parseJudgePrimary(shadow, `judge_shadows.${role}`, decisionModels);
    } else {
      shadows[role as JudgeShadowOnlyRole] = parseShadowArm(shadow, `judge_shadows.${role}`, decisionModels);
    }
  }
  return { shadows, primaries };
}

/** The plan-authorship effort floor the Architect must meet or exceed (§9). */
const ARCHITECT_EFFORT_FLOOR = "high";

/** Default location of the table, under a repo/workspace root. */
export function mountsPath(root: string): string {
  return join(root, ".remudero", "mounts.yaml");
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validate a `Record<string, number>` ordering block (tiers / efforts). */
function parseOrdering(raw: unknown, name: string): Record<string, number> {
  if (!isObject(raw)) throw new MountsError(`'${name}' must be a mapping of name → rank.`);
  const out: Record<string, number> = {};
  const keys = Object.keys(raw);
  if (keys.length === 0) throw new MountsError(`'${name}' must not be empty.`);
  for (const key of keys) {
    const rank = raw[key];
    if (typeof rank !== "number" || !Number.isInteger(rank) || rank <= 0) {
      throw new MountsError(`'${name}.${key}' must be a positive integer rank, got ${JSON.stringify(rank)}.`);
    }
    out[key] = rank;
  }
  return out;
}

/** Validate one mount cell, checking its model/effort resolve in the orderings. */
function parseMount(
  raw: unknown,
  where: string,
  tiers: Record<string, number>,
  efforts: Record<string, number>,
): Mount {
  if (!isObject(raw)) throw new MountsError(`mount ${where} must be a mapping.`);
  const { model, effort, max_turns, context_budget, provider, squeeze_model } = raw;
  if (typeof model !== "string" || !(model in tiers)) {
    throw new MountsError(`mount ${where}: 'model' must be one of ${Object.keys(tiers).join(", ")}, got ${JSON.stringify(model)}.`);
  }
  if (typeof effort !== "string" || !(effort in efforts)) {
    throw new MountsError(`mount ${where}: 'effort' must be one of ${Object.keys(efforts).join(", ")}, got ${JSON.stringify(effort)}.`);
  }
  if (typeof max_turns !== "number" || !Number.isInteger(max_turns) || max_turns <= 0) {
    throw new MountsError(`mount ${where}: 'max_turns' must be a positive integer, got ${JSON.stringify(max_turns)}.`);
  }
  if (typeof context_budget !== "number" || !Number.isInteger(context_budget) || context_budget <= 0) {
    throw new MountsError(`mount ${where}: 'context_budget' must be a positive integer, got ${JSON.stringify(context_budget)}.`);
  }
  // W1-T3711: REFUSED, BECAUSE NOTHING SELECTS FROM IT. The field parses, validates against `tiers:`
  // and folds into the Tier Invariant below — and then no dispatch reads it. MEASURED on origin/main:
  // `judgeModel(` has ZERO callers outside config.ts, `architectModel(`'s only live site passes ONE
  // argument (pinned there by fb-1784921980488-44b355 §4, where passing `mountsTable` is a MODEL
  // CHANGE for that lane, not a cleanup), and `squeezeModel` is read nowhere but config.ts itself.
  //
  // SO AN OPERATOR COULD SET THE SEAT MEANT TO SURVIVE A MAXED SUBSCRIPTION AND GET A GREEN LOAD, A
  // SATISFIED INVARIANT, AND THE SUBSCRIPTION MODEL ANYWAY. Silent dead config is worse than absent
  // config: absent config fails the moment someone looks for it, this one looks configured. A load
  // error that names the missing half is the honest state until a seat exists to select from.
  //
  // This refuses rather than deletes on purpose: whether the right answer is to WIRE a seat or to
  // REMOVE the two unreachable resolvers is an operator ruling (W1-T3711's falsifier), and refusing
  // keeps both open while making the gap loud. No host sets the field today — verified against
  // .remudero/mounts.yaml on origin/main — so nothing breaks by refusing it now.
  if (squeeze_model !== undefined) {
    throw new MountsError(
      `mount ${where}: 'squeeze_model' is set but NOTHING READS IT — no dispatch selects a squeeze ` +
        `seat, so this row would silently keep using '${String(model)}' under a maxed subscription. ` +
        `Remove the field, or wire a seat first (W1-T3711). The subscription-exhaustion path that ` +
        `DOES work today is config.overflow: "api_key" (W1-T3705) and the cash fallback ` +
        `(workerProviders.cashFallbackWhenBlocked, W1-T3692).`,
    );
  }
  if (provider !== undefined && !isWorkerProviderId(provider)) {
    throw new MountsError(`mount ${where}: 'provider' must be one of ${JSON.stringify(WORKER_PROVIDER_IDS)}, got ${JSON.stringify(provider)}.`);
  }
  // W1-T3607: normalise at THIS read boundary — a row written `provider: openweight` (wire surface
  // 5 of the deprecation design) resolves to the canonical `cash` id here, once, so every consumer
  // of a parsed Mount sees only the canonical spelling.
  const normalizedProvider = provider === undefined ? undefined : (canonicalWorkerProviderId(provider) as WorkerProviderId);
  return {
    model,
    effort,
    maxTurns: max_turns,
    contextBudget: context_budget,
      ...(normalizedProvider === undefined ? {} : { provider: normalizedProvider }),
  };
}

/**
 * Resolve a Claude model's declared capability rank (W1-T2573). TOTAL for every model that can
 * reach it, so it asserts nothing of its own: the invariant it would otherwise re-check is
 * already enforced — and tested — at the two places that actually own it. {@link parseMount}
 * refuses a `model` absent from `tiers` ("'model' must be one of …"), and
 * {@link parseCapabilities} refuses a `tiers` key absent from `capabilities.claude`
 * ("'capabilities.claude' is missing a capability for '<model>'"). Every caller below passes a
 * model that came through `parseMount` against the SAME `tiers` object `parseCapabilities` was
 * given, so both lookups always resolve. A third copy of the rule here could never execute; the
 * two above are where a regression is caught, by name.
 */
function capabilityRank(capabilities: CapabilityLadder, model: string): number {
  return capabilities.ladder[capabilities.claude[model]];
}

/**
 * Enforce the Tier Invariant (G-17) against a parsed table.
 * @param opts.thinkingDefault the operator's `thinking_default` (per-instance config, §9); when
 *        given, the Architect's effort must also meet it. The plan-authorship floor
 *        ({@link ARCHITECT_EFFORT_FLOOR}) is enforced unconditionally.
 */
/** G-17 as amended 2026-09-24 (DECISIONS.md): these rows may be a frontier PEER, never above. Code, so data cannot widen it. */
export function frontierPeerWorkerRow(risk: string, cls: string): boolean {
  return risk === "high" || cls === DESIGN_TASK_CLASS;
}

function enforceTierInvariant(m: Mounts, thinkingDefault?: string): void {
  const architectTier = m.tiers[m.architect.model];
  const judgeTier = m.tiers[m.judge.model];
  // A SQUEEZE SEAT FACES THE SAME BAR. The fallback is reached exactly when the fleet is
  // most constrained, which is the worst moment to discover the Architect now ranks at or below
  // the workers it supervises. Taking the MINIMUM of the seat and its fallback means the table
  // cannot load unless BOTH dominate -- a squeeze can change which model holds a seat, never
  // whether that seat outranks the floor beneath it.
  // W1-T3711: the seat/fallback MINIMUM is gone with the squeeze seat it guarded. `parseMount`
  // refuses `squeeze_model`, so no row can carry a second model for these seats and the floor is
  // simply the seat's own tier again.
  const architectFloor = architectTier;
  const judgeFloor = judgeTier;
  // W1-T2573: when the table declares a `capabilities` axis, the SAME invariant is ALSO
  // enforced on capability RANK — the provider-neutral generalisation (rationale point 3):
  // capability rank is what a worker riding a different vendor would be compared on, since
  // such a worker has no place on the Claude-only `tiers` ladder at all. This is purely
  // ADDITIVE — it never relaxes the `tiers`-based check below, only adds a second gate when
  // capability data is present, so a table that omits `capabilities` validates exactly as it
  // always has.
  const architectCapabilityRank = m.capabilities ? capabilityRank(m.capabilities, m.architect.model) : undefined;
  const judgeCapabilityRank = m.capabilities ? capabilityRank(m.capabilities, m.judge.model) : undefined;
  // architect.tier > max(worker.tier): strict model-tier dominance.
  // judge.tier > max(worker.tier): the Layer-2 flight judge (W1-T21) must ALSO
  // ride strictly above every worker it may supervise — same enforcement shape,
  // a separate entity. W1-T167: descends into the class layer too — a cheapened
  // docs/plan-lint row is still a worker mount and must clear the SAME floor.
  for (const [type, byRisk] of Object.entries(m.routes)) {
    for (const [risk, byClass] of Object.entries(byRisk)) {
      for (const [cls, mount] of Object.entries(byClass)) {
        const workerTier = m.tiers[mount.model];
        const peer = frontierPeerWorkerRow(risk, cls);
        if (peer ? workerTier > architectFloor : workerTier >= architectFloor) {
          throw new TierInvariantError(
            `Tier Invariant (G-17) violated: worker routes.${type}.${risk}.${cls} rides '${mount.model}' (tier ${workerTier}) which is not strictly below the Architect '${m.architect.model}' (tier ${architectTier}). The Architect must ride a higher tier than every worker.`,
          );
        }
        if (peer ? workerTier > judgeFloor : workerTier >= judgeFloor) {
          throw new TierInvariantError(
            `Tier Invariant (G-17) violated: worker routes.${type}.${risk}.${cls} rides '${mount.model}' (tier ${workerTier}) which is not strictly below the flight judge '${m.judge.model}' (tier ${judgeTier}). The Layer-2 judge must ride a higher tier than every worker it supervises.`,
          );
        }
        if (m.capabilities && architectCapabilityRank !== undefined) {
          const workerCapabilityRank = capabilityRank(m.capabilities, mount.model);
          if (peer ? workerCapabilityRank > architectCapabilityRank : workerCapabilityRank >= architectCapabilityRank) {
            throw new TierInvariantError(
              `Tier Invariant (G-17) violated on the capability axis (W1-T2573): worker routes.${type}.${risk}.${cls} rides '${mount.model}' (capability '${m.capabilities.claude[mount.model]}', rank ${workerCapabilityRank}) which is not strictly below the Architect '${m.architect.model}' (capability '${m.capabilities.claude[m.architect.model]}', rank ${architectCapabilityRank}). This is the provider-neutral generalisation of the tiers-based check above: it must hold on capability rank too, so it stays enforceable when a worker rides a different vendor.`,
            );
          }
          if (
            judgeCapabilityRank !== undefined &&
            (peer ? workerCapabilityRank > judgeCapabilityRank : workerCapabilityRank >= judgeCapabilityRank)
          ) {
            throw new TierInvariantError(
              `Tier Invariant (G-17) violated on the capability axis (W1-T2573): worker routes.${type}.${risk}.${cls} rides '${mount.model}' (capability '${m.capabilities.claude[mount.model]}', rank ${workerCapabilityRank}) which is not strictly below the flight judge '${m.judge.model}' (capability '${m.capabilities.claude[m.judge.model]}', rank ${judgeCapabilityRank}).`,
            );
          }
        }
      }
    }
  }
  // architect.effort ≥ plan-authorship floor.
  const architectEffort = m.efforts[m.architect.effort];
  const floor = m.efforts[ARCHITECT_EFFORT_FLOOR];
  if (floor === undefined) {
    throw new MountsError(`'efforts' must define '${ARCHITECT_EFFORT_FLOOR}' (the Architect effort floor).`);
  }
  if (architectEffort < floor) {
    throw new TierInvariantError(
      `Tier Invariant (G-17) violated: Architect effort '${m.architect.effort}' is below the plan-authorship floor '${ARCHITECT_EFFORT_FLOOR}'.`,
    );
  }
  // architect.effort ≥ thinking_default (when supplied by the caller).
  if (thinkingDefault !== undefined) {
    const wanted = m.efforts[thinkingDefault];
    if (wanted === undefined) {
      throw new MountsError(`thinking_default '${thinkingDefault}' is not a known effort (${Object.keys(m.efforts).join(", ")}).`);
    }
    if (architectEffort < wanted) {
      throw new TierInvariantError(
        `Tier Invariant (G-17) violated: Architect effort '${m.architect.effort}' is below the operator thinking_default '${thinkingDefault}'.`,
      );
    }
  }
}

/** Every key {@link parseCapabilities} reads under `capabilities`. It types that function's `raw`, so reading a key missing here does not compile. */
const CAPABILITY_KEYS = [
  "ladder", "claude", "claude_candidates", "claude_alias_lead", "codex", "cash", "openweight", "provider_preference", "preference_cohort", "role_preference", "subscription_only",
] as const;

/**
 * Validate the OPTIONAL `capabilities` block (W1-T2573) — see {@link CapabilityLadder}. Only
 * called when `raw.capabilities` is present at all; a table that omits the key entirely gets
 * `mounts.capabilities === undefined` and validates exactly as it did before this axis existed.
 * Once the key IS present, though, every one of its rows is REQUIRED: a `ladder` name, a
 * `claude` mapping covering every `tiers` key, and a `codex` row for every (capability, effort)
 * pair — this is what makes cross-provider routing a TABLE LOOKUP rather than a substring match,
 * so a gap in the table is a load-time refusal, not a runtime guess.
 */
function parseCapabilities(
  block: unknown,
  tiers: Record<string, number>,
  efforts: Record<string, number>,
): CapabilityLadder {
  if (!isObject(block)) throw new MountsError("'capabilities' must be a mapping of ladder/claude/codex.");
  const raw: Partial<Record<(typeof CAPABILITY_KEYS)[number], unknown>> = block;
  const ladder = parseOrdering(raw.ladder, "capabilities.ladder");

  if (!isObject(raw.claude)) {
    throw new MountsError("'capabilities.claude' must be a mapping of Claude model name -> capability.");
  }
  const claude: Record<string, string> = {};
  for (const [model, capability] of Object.entries(raw.claude)) {
    if (typeof capability !== "string" || !(capability in ladder)) {
      throw new MountsError(
        `'capabilities.claude.${model}' must name a capability in 'capabilities.ladder' (${Object.keys(ladder).join(", ")}), got ${JSON.stringify(capability)}.`,
      );
    }
    claude[model] = capability;
  }
  for (const model of Object.keys(tiers)) {
    if (!(model in claude)) {
      throw new MountsError(
        `'capabilities.claude' is missing a capability for '${model}' — every 'tiers' model must resolve one once 'capabilities' is declared (W1-T2573).`,
      );
    }
  }

  if (!isObject(raw.claude_candidates)) {
    throw new MountsError("'capabilities.claude_candidates' must be a mapping of capability -> model list.");
  }
  const claudeCandidates: Record<string, string[]> = {};
  const candidateModels = new Set<string>();
  for (const capability of Object.keys(ladder)) {
    const models = raw.claude_candidates[capability];
    if (!Array.isArray(models) || models.length === 0 || !models.every((entry) => typeof entry === "string" && entry.length > 0)) {
      throw new MountsError(
        `'capabilities.claude_candidates.${capability}' must be a non-empty list of model ids, got ${JSON.stringify(models)}.`,
      );
    }
    if (new Set(models).size !== models.length) {
      throw new MountsError(`'capabilities.claude_candidates.${capability}' must not contain duplicate model ids.`);
    }
    for (const model of models as string[]) {
      if (!claudeModelDisplayName(model)) {
        throw new MountsError(`Claude candidate '${model}' must be a supported concrete Claude model id.`);
      }
      if (candidateModels.has(model)) {
        throw new MountsError(`Claude candidate '${model}' appears in more than one capability list.`);
      }
      if (claude[model] !== capability) {
        throw new MountsError(
          `Claude candidate '${model}' must map to '${capability}' in 'capabilities.claude', got ${JSON.stringify(claude[model])}.`,
        );
      }
      candidateModels.add(model);
    }
    claudeCandidates[capability] = [...(models as string[])];
  }
  for (const model of Object.keys(claude).filter((name) => name.startsWith("claude-"))) {
    if (!candidateModels.has(model)) {
      throw new MountsError(`concrete Claude model '${model}' is missing from 'capabilities.claude_candidates'.`);
    }
  }

  let claudeAliasLead: Record<string, string> | undefined;
  if (raw.claude_alias_lead !== undefined) {
    if (!isObject(raw.claude_alias_lead)) {
      throw new MountsError("'capabilities.claude_alias_lead' must be a mapping of capability -> Claude model id.");
    }
    claudeAliasLead = {};
    for (const [capability, model] of Object.entries(raw.claude_alias_lead)) {
      if (typeof model !== "string" || !Object.hasOwn(claudeCandidates, capability) || !claudeCandidates[capability].includes(model)) {
        throw new MountsError(
          `'capabilities.claude_alias_lead.${capability}' must name a model in 'capabilities.claude_candidates.${capability}', got ${JSON.stringify(model)}.`,
        );
      }
      claudeAliasLead[capability] = model;
    }
  }

  if (!isObject(raw.codex)) {
    throw new MountsError("'capabilities.codex' must be a mapping of capability -> effort -> model list.");
  }
  const codex: Record<string, Record<string, string[]>> = {};
  for (const capability of Object.keys(ladder)) {
    const byEffort = raw.codex[capability];
    if (!isObject(byEffort)) {
      throw new MountsError(`'capabilities.codex.${capability}' must be a mapping of effort -> model list.`);
    }
    codex[capability] = {};
    for (const effort of Object.keys(efforts)) {
      const models = byEffort[effort];
      if (!Array.isArray(models) || models.length === 0 || !models.every((entry) => typeof entry === "string" && entry.length > 0)) {
        throw new MountsError(
          `'capabilities.codex.${capability}.${effort}' must be a non-empty list of model ids, got ${JSON.stringify(models)}.`,
        );
      }
      codex[capability][effort] = [...(models as string[])];
    }
  }

  // W1-T3607: `cash` is the canonical key; `openweight` is read as a deprecated alias when `cash` is
  // absent, so a still-old-spelled table (wire surface 4 of the deprecation design) keeps loading.
  // Whichever key was actually present is used in error messages, so a refusal points at the row the
  // table really carries rather than the name it might not have.
  const cashKeyName = raw.cash !== undefined ? "cash" : "openweight";
  const cashSource = raw.cash ?? raw.openweight;
  let cash: Record<string, Record<string, string[]>> | undefined;
  if (cashSource !== undefined) {
    if (!isObject(cashSource)) {
      throw new MountsError(`'capabilities.${cashKeyName}' must be a mapping of capability -> effort -> model list.`);
    }
    cash = {};
    for (const capability of Object.keys(ladder)) {
      const byEffort = cashSource[capability];
      if (!isObject(byEffort)) {
        throw new MountsError(`'capabilities.${cashKeyName}.${capability}' must be a mapping of effort -> model list.`);
      }
      cash[capability] = {};
      for (const effort of Object.keys(efforts)) {
        const models = byEffort[effort];
        if (!Array.isArray(models) || models.length === 0 || !models.every((entry) => typeof entry === "string" && entry.length > 0)) {
          throw new MountsError(
            `'capabilities.${cashKeyName}.${capability}.${effort}' must be a non-empty list of model ids, got ${JSON.stringify(models)}.`,
          );
        }
        cash[capability][effort] = [...(models as string[])];
      }
    }
  }

  // Mirrored onto BOTH fields: `openWeightCandidatesForCapability` (worker-provider.ts) and any
  // caller that constructs a CapabilityLadder-shaped object directly (bypassing this loader) may
  // still read the deprecated `openweight` key — there is exactly one parsed source of truth here,
  // so the two fields can never drift apart.
  let providerPreference: Record<string, "claude" | "codex"> | undefined;
  if (raw.provider_preference !== undefined) {
    if (!isObject(raw.provider_preference)) {
      throw new MountsError("'capabilities.provider_preference' must be a mapping of capability -> provider.");
    }
    providerPreference = {};
    for (const [capability, provider] of Object.entries(raw.provider_preference)) {
      if (!(capability in ladder)) {
        throw new MountsError(`'capabilities.provider_preference.${capability}' names a capability the ladder does not declare.`);
      }
      // `cash` never enters the auction, so it cannot be preferred there.
      if (provider !== "claude" && provider !== "codex") {
        throw new MountsError(
          `'capabilities.provider_preference.${capability}' must be "claude" or "codex", got ${JSON.stringify(provider)}.`,
        );
      }
      providerPreference[capability] = provider;
    }
  }

  let preferenceCohort: Record<string, PreferenceCohort> | undefined;
  if (raw.preference_cohort !== undefined) {
    if (!isObject(raw.preference_cohort)) throw new MountsError("'capabilities.preference_cohort' must be a mapping of capability -> cohort.");
    preferenceCohort = {};
    for (const [capability, row] of Object.entries(raw.preference_cohort)) {
      const at = `'capabilities.preference_cohort.${capability}'`;
      if (!(capability in ladder)) throw new MountsError(`${at} names a capability the ladder does not declare.`);
      const { id, share, review_reserve_percent: reserve } = isObject(row) ? row : {};
      if (typeof id !== "string" || id === "") throw new MountsError(`${at} needs an id.`);
      if (typeof share !== "number" || !(share >= 0 && share <= 1)) throw new MountsError(`${at} needs a share from 0 to 1.`);
      if (typeof reserve !== "number" || !(reserve >= 0 && reserve < 100)) throw new MountsError(`${at} needs a review_reserve_percent from 0 to under 100.`);
      preferenceCohort[capability] = { id, share, reviewReservePercent: reserve };
    }
  }

  let rolePreference: Partial<Record<RoutingRole, "claude" | "codex">> | undefined;
  if (raw.role_preference !== undefined) {
    if (!isObject(raw.role_preference)) {
      throw new MountsError("'capabilities.role_preference' must be a mapping of worker role -> provider.");
    }
    rolePreference = {};
    for (const [role, provider] of Object.entries(raw.role_preference)) {
      const known = ROUTING_ROLES.find((candidate) => candidate === role);
      if (known === undefined) {
        throw new MountsError(
          `'capabilities.role_preference.${role}' names a worker role the router cannot tell apart (${ROUTING_ROLES.join(", ")}).`,
        );
      }
      // `cash` never enters the auction, so it cannot be preferred there.
      if (provider !== "claude" && provider !== "codex") {
        throw new MountsError(
          `'capabilities.role_preference.${role}' must be "claude" or "codex", got ${JSON.stringify(provider)}.`,
        );
      }
      rolePreference[known] = provider;
    }
  }

  let subscriptionOnly: string[] | undefined;
  if (raw.subscription_only !== undefined) {
    const listed = raw.subscription_only;
    if (!Array.isArray(listed) || !listed.every((entry) => typeof entry === "string" && entry in ladder)) {
      throw new MountsError(
        `'capabilities.subscription_only' must be a list of ladder capabilities, got ${JSON.stringify(listed)}.`,
      );
    }
    subscriptionOnly = [...listed];
  }

  return {
    ladder,
    claude,
    claudeCandidates,
    ...(claudeAliasLead ? { claudeAliasLead } : {}),
    codex,
    ...(cash ? { cash, openweight: cash } : {}),
    ...(providerPreference ? { providerPreference } : {}),
    ...(preferenceCohort ? { preferenceCohort } : {}),
    ...(rolePreference ? { rolePreference } : {}),
    ...(subscriptionOnly ? { subscriptionOnly } : {}),
  };
}

/**
 * Validate one `routes.<type>.<risk>` cell: a mapping of class → {@link Mount} (W1-T167). MUST
 * define a {@link DEFAULT_TASK_CLASS} ("src") row — the fallback {@link resolveMountForClass}
 * takes when a task's derived class has no row of its own. A legacy FLAT mount cell (the
 * pre-W1-T167 shape — `model`/`effort` keys directly under the risk band) is REJECTED here, not
 * silently upgraded: its `model` field fails {@link parseMount}'s own object check, naming the
 * offending path, rather than resolving into a nonsense class named "model".
 */
function parseRiskCell(
  raw: unknown,
  where: string,
  tiers: Record<string, number>,
  efforts: Record<string, number>,
): Record<string, Mount> {
  if (!isObject(raw)) throw new MountsError(`'${where}' must be a mapping of class → mount.`);
  const classes = Object.keys(raw);
  if (classes.length === 0) throw new MountsError(`'${where}' must not be empty.`);
  const out: Record<string, Mount> = {};
  for (const cls of classes) {
    out[cls] = parseMount(raw[cls], `${where}.${cls}`, tiers, efforts);
  }
  if (!(DEFAULT_TASK_CLASS in out)) {
    throw new MountsError(
      `'${where}' must define a '${DEFAULT_TASK_CLASS}' class row — the fallback every other class' miss resolves to (W1-T167); have classes: ${classes.join(", ")}.`,
    );
  }
  return out;
}

/** Options for {@link validateMounts} / {@link loadMounts}. */
export interface MountsOptions {
  /** Operator `thinking_default` (per-instance config, §9); enforces the floor. */
  thinkingDefault?: string;
}

/** Every key {@link validateMounts} reads at the top level. It types that function's `raw`, as {@link CAPABILITY_KEYS} does. */
const TABLE_KEYS = [
  "tiers", "efforts", "capabilities", "architect", "judge", "escalation_judge", "decision_models", "verify_human_judge", "machine_filing_judge", "ci_judge",
  "fix_progress_judge", "risk_judge", "risk_second_opinion", "feedback_summary", "step_up", "judge_shadows", "synthesis", "routes",
] as const;

/**
 * Validate a raw (parsed-YAML) value into a {@link Mounts}, enforcing the Tier Invariant. Throws
 * {@link MountsError} / {@link TierInvariantError} on any structural or semantic violation.
 */
export function validateMounts(table: unknown, opts: MountsOptions = {}): Mounts {
  if (!isObject(table)) throw new MountsError("mounts.yaml must be a mapping.");
  const raw: Partial<Record<(typeof TABLE_KEYS)[number], unknown>> = table;
  const tiers = parseOrdering(raw.tiers, "tiers");
  const efforts = parseOrdering(raw.efforts, "efforts");
  // W1-T2573: OPTIONAL — present in `.remudero/mounts.yaml` itself; absent in every fixture
  // that predates this axis, which must keep validating unchanged (see parseCapabilities).
  const capabilities = raw.capabilities === undefined ? undefined : parseCapabilities(raw.capabilities, tiers, efforts);
  const architect = parseMount(raw.architect, "architect", tiers, efforts);
  const judge = parseMount(raw.judge, "judge", tiers, efforts);
  const escalationJudge =
    raw.escalation_judge === undefined ? undefined : parseMount(raw.escalation_judge, "escalation_judge", tiers, efforts);
  const decisionModels = raw.decision_models === undefined ? undefined : parseDecisionModels(raw.decision_models);
  const verifyHumanJudge =
    raw.verify_human_judge === undefined ? undefined : parseJudgeMount(raw.verify_human_judge, "verify_human_judge", tiers, efforts, decisionModels);
  const machineFilingJudge =
    raw.machine_filing_judge === undefined ? undefined : parseMount(raw.machine_filing_judge, "machine_filing_judge", tiers, efforts);
  const ciJudge = raw.ci_judge === undefined ? undefined : parseJudgeMount(raw.ci_judge, "ci_judge", tiers, efforts, decisionModels);
  const fixProgressJudge =
    raw.fix_progress_judge === undefined ? undefined : parseJudgeMount(raw.fix_progress_judge, "fix_progress_judge", tiers, efforts, decisionModels);
  const riskJudge = raw.risk_judge === undefined ? undefined : parseJudgeMount(raw.risk_judge, "risk_judge", tiers, efforts, decisionModels);
  const riskSecondOpinion =
    raw.risk_second_opinion === undefined ? undefined : parseMount(raw.risk_second_opinion, "risk_second_opinion", tiers, efforts);
  const feedbackSummary =
    raw.feedback_summary === undefined ? undefined : parseJudgeMount(raw.feedback_summary, "feedback_summary", tiers, efforts, decisionModels);
  const stepUp = raw.step_up === undefined ? undefined : parseMount(raw.step_up, "step_up", tiers, efforts);
  const judgeSection = raw.judge_shadows === undefined ? undefined : parseJudgeShadows(raw.judge_shadows, decisionModels);
  const judgeShadows = judgeSection?.shadows;
  const judgePrimaries = judgeSection === undefined || Object.keys(judgeSection.primaries).length === 0 ? undefined : judgeSection.primaries;

  // W1-T2559: synthesis rungs — each REQUIRED, validated like architect/judge, never a fallback.
  if (!isObject(raw.synthesis)) throw new MountsError(`'synthesis' must be a mapping of role → mount (${SYNTHESIS_ROLES.join(", ")}).`);
  const synthesis = {} as Record<SynthesisRole, Mount>;
  for (const role of SYNTHESIS_ROLES) {
    if (!(role in raw.synthesis)) throw new MountsError(`'synthesis.${role}' is required.`);
    synthesis[role] = parseMount(raw.synthesis[role], `synthesis.${role}`, tiers, efforts);
  }

  if (!isObject(raw.routes)) throw new MountsError("'routes' must be a mapping of task_type → risk → class → mount.");
  const routes: Record<string, Record<string, Record<string, Mount>>> = {};
  const routeTypes = Object.keys(raw.routes);
  if (routeTypes.length === 0) throw new MountsError("'routes' must not be empty.");
  for (const type of routeTypes) {
    const byRisk = raw.routes[type];
    if (!isObject(byRisk)) throw new MountsError(`'routes.${type}' must be a mapping of risk → class → mount.`);
    const risks = Object.keys(byRisk);
    if (risks.length === 0) throw new MountsError(`'routes.${type}' must not be empty.`);
    routes[type] = {};
    for (const risk of risks) {
      routes[type][risk] = parseRiskCell(byRisk[risk], `routes.${type}.${risk}`, tiers, efforts);
    }
  }

  const mounts: Mounts = { tiers, efforts, ...(capabilities ? { capabilities } : {}), architect, judge, ...(escalationJudge ? { escalation_judge: escalationJudge } : {}), ...(verifyHumanJudge ? { verify_human_judge: verifyHumanJudge } : {}), ...(machineFilingJudge ? { machine_filing_judge: machineFilingJudge } : {}), ...(ciJudge ? { ci_judge: ciJudge } : {}), ...(fixProgressJudge ? { fix_progress_judge: fixProgressJudge } : {}), ...(riskJudge ? { risk_judge: riskJudge } : {}), ...(riskSecondOpinion ? { risk_second_opinion: riskSecondOpinion } : {}), ...(feedbackSummary ? { feedback_summary: feedbackSummary } : {}), ...(stepUp ? { step_up: stepUp } : {}), synthesis, routes, ...(decisionModels ? { decision_models: decisionModels } : {}), ...(judgeShadows ? { judge_shadows: judgeShadows } : {}), ...(judgePrimaries ? { judge_primaries: judgePrimaries } : {}) };
  // G-17 FIRST: checking the step-up ahead of it MASKED the Tier Invariant's own message, so a
  // table violating G-17 reported the step-up's refusal instead. Both fire; only the order moved.
  enforceTierInvariant(mounts, opts.thinkingDefault);
  enforceSubscriptionOnly(mounts);
  // The step-up may share the Architect's tier, just as the Judge can. G-17's strict tier
  // comparison applies to worker routes. Operator ruling 2026-09-22.
  if (stepUp && tiers[stepUp.model] > tiers[architect.model]) {
    throw new MountsError(
      `'step_up' (${stepUp.model}, tier ${tiers[stepUp.model]}) must not outrank the Architect (${architect.model}, tier ${tiers[architect.model]}) — a peer tier is allowed, above it is not.`,
    );
  }
  return mounts;
}

/** True when `model` resolves to a capability the table declares subscription-only. */
export function subscriptionOnlyModel(capabilities: CapabilityLadder | undefined, model: string | undefined): boolean {
  const listed = capabilities?.subscriptionOnly;
  if (listed === undefined || model === undefined) return false;
  const capability = capabilities!.claude[model.toLowerCase()];
  return capability !== undefined && listed.includes(capability);
}

/** No mount may pin a subscription-only model to a pay-per-token provider (ruling 2026-09-24). */
function enforceSubscriptionOnly(m: Mounts): void {
  const rows: Array<[string, Mount | undefined]> = [
    ["architect", m.architect],
    ["judge", m.judge],
    ["escalation_judge", m.escalation_judge],
    ["verify_human_judge", m.verify_human_judge],
    ["machine_filing_judge", m.machine_filing_judge],
    ["ci_judge", m.ci_judge],
    ["fix_progress_judge", m.fix_progress_judge],
    ["risk_judge", m.risk_judge],
    ["risk_second_opinion", m.risk_second_opinion],
    ["feedback_summary", m.feedback_summary],
    ["step_up", m.step_up],
    ...Object.entries(m.synthesis).map(([role, mount]): [string, Mount] => [`synthesis.${role}`, mount]),
    ...Object.entries(m.routes).flatMap(([type, byRisk]) =>
      Object.entries(byRisk).flatMap(([risk, byClass]) =>
        Object.entries(byClass).map(([cls, mount]): [string, Mount] => [`routes.${type}.${risk}.${cls}`, mount]))),
  ];
  for (const [where, mount] of rows) {
    if (mount?.provider === "cash" && subscriptionOnlyModel(m.capabilities, mount.model)) {
      throw new MountsError(`mount ${where}: '${mount.model}' is subscription-only and cannot be pinned to cash.`);
    }
  }
}

/**
 * W1-T15901: the mounts table under `primaryRoot` when it has one, otherwise the one under `fallbackRoot`. `rmd plan`
 * reads a product checkout first and the instance install root second, because a product repository (remudero-site,
 * oley-arcade) carries no `.remudero/` and the daemon runs that instance with the install root's table. Only a
 * confirmed ABSENT primary table falls through: a malformed one, or a Tier Invariant violation, still throws. With
 * neither present it throws {@link MountsMissingError} naming both paths.
 */
export function loadMountsWithFallback(primaryRoot: string, fallbackRoot: string, opts: MountsOptions = {}): Mounts {
  const primary = mountsPath(primaryRoot);
  try {
    return loadMounts(primary, opts);
  } catch (error) {
    if (!(error instanceof MountsMissingError)) throw error;
  }
  const fallback = mountsPath(fallbackRoot);
  try {
    return loadMounts(fallback, opts);
  } catch (error) {
    if (error instanceof MountsMissingError) throw new MountsMissingError(`${primary} or ${fallback}`);
    throw error;
  }
}

/** The tree this code runs from, from src/lib and a dist/child-entries bundle alike (run-child.ts's OWN_TREE). */
const OWN_TREE = fileURLToPath(new URL("../../", import.meta.url));

/**
 * W1-T17864: the mounts table for a caller that only has `config.root`. On the fleet that folder holds the daemon's
 * state and no `.remudero/`, so the table of the code that is running answers. A table under `config.root` still wins,
 * and a malformed one still throws.
 */
export function loadMountsForConfigRoot(configRoot: string, ownTree: string = OWN_TREE): Mounts {
  return loadMountsWithFallback(configRoot, ownTree);
}

/** The keys of a table, at the top level and under `capabilities`, that this code does not read. */
function unknownKeys(table: Record<string, unknown>): string[] {
  const { capabilities } = table;
  return [
    ...Object.keys(table).filter((key) => !(TABLE_KEYS as readonly string[]).includes(key)),
    ...(isObject(capabilities) ? Object.keys(capabilities) : [])
      .filter((key) => !(CAPABILITY_KEYS as readonly string[]).includes(key)).map((key) => `capabilities.${key}`),
  ].sort();
}

/** The file `path` names once symlinks are followed: the running tree's own path is a real one, a caller's need not be. */
function realFile(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path); // no such file, for a running tree with no table of its own
  }
}

/** W1-T17914, for this process only: the last table whose keys were all known, by path, and the unknown keys already reported. */
const understoodTables = new Map<string, unknown>();
const reportedUnknownKeys = new Set<string>();

/**
 * Load, parse, and validate `.remudero/mounts.yaml` from `path`. W1-T17914: the table can be newer than the running code.
 * When it holds an unknown key, the last table this process understood at that path answers, and one row names the keys.
 * With none, the table answers without the unknown rule. A table this code refuses still throws. Only the install root's
 * own table is remembered: a worker checkout's path is short-lived, also when the checkout is inside the install root.
 */
export function loadMounts(path: string, opts: MountsOptions = {}, ownTree: string = OWN_TREE): Mounts {
  return loadMountsNamingUnknownKeys(path, opts, ownTree).mounts;
}

/** W1-T18467: {@link loadMounts}, which also tells the caller the keys of the table at `path` that this code does not know. */
export function loadMountsNamingUnknownKeys(
  path: string, opts: MountsOptions = {}, ownTree: string = OWN_TREE,
): { mounts: Mounts; unknownKeys: string[] } {
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new MountsMissingError(path);
    throw new MountsError(`mounts.yaml is not valid YAML (${path}): ${String(err)}`);
  }
  const mounts = validateMounts(raw, opts);
  const keys = unknownKeys(raw as Record<string, unknown>);
  const file = realFile(path);
  if (keys.length === 0) {
    if (file === realFile(mountsPath(ownTree))) understoodTables.set(file, raw);
    return { mounts, unknownKeys: keys };
  }
  const understood = understoodTables.get(file);
  const report = JSON.stringify([file, keys]);
  if (!reportedUnknownKeys.has(report)) {
    reportedUnknownKeys.add(report);
    console.error(JSON.stringify({ event: "mounts.newer_than_code", path, keys, kept: understood !== undefined }));
  }
  return { mounts: understood === undefined ? mounts : validateMounts(understood, opts), unknownKeys: keys };
}

/**
 * Resolve the mount for a (task_type, risk) at the {@link DEFAULT_TASK_CLASS} — the pre-W1-T167
 * call shape, still used by every caller that has no class to route on (the fresh reviewer, the
 * fix rung, the Architect/judge spawns). Throws {@link MountsError} when the table has no cell for
 * that key (a miss is a config gap, not a silent fallback). Equivalent to
 * `resolveMountForClass(m, taskType, risk, DEFAULT_TASK_CLASS).mount`.
 */
export function resolveMount(m: Mounts, taskType: string, risk: string): Mount {
  return resolveMountForClass(m, taskType, risk, DEFAULT_TASK_CLASS).mount;
}

/** What {@link resolveMountForClass} resolved, including whether it had to fall back. */
export interface MountClassResolution {
  mount: Mount;
  /** The class the caller asked for. */
  requestedClass: string;
  /** The class the returned mount actually belongs to — differs from
   *  `requestedClass` only when `fellBackToDefault` is true. */
  resolvedClass: string;
  /** True when `requestedClass` had no row and the {@link DEFAULT_TASK_CLASS}
   *  row was used instead. The CALLER is responsible for ledgering this LOUDLY
   *  (W1-T167 acceptance: a class miss must never be a silent fallback) — this
   *  function is a pure resolver, no I/O, matching resolveMount's own shape. */
  fellBackToDefault: boolean;
}

/**
 * Resolve the mount for a (task_type, risk, class) — the W1-T167 routing
 * lookup. An unrouted task_type or risk is a config gap (throws
 * {@link MountsError}, same as {@link resolveMount}). An unrouted CLASS is
 * different: it falls back to the risk cell's {@link DEFAULT_TASK_CLASS} row
 * (guaranteed present by {@link parseRiskCell} at load) rather than throwing,
 * because an unanticipated class is expected — the table only carries cheap
 * rows for the classes it has evidence for — but the caller MUST ledger the
 * fallback loudly (`fellBackToDefault`), never silently.
 */
export function resolveMountForClass(m: Mounts, taskType: string, risk: string, taskClass: string): MountClassResolution {
  const byRisk = m.routes[taskType];
  if (!byRisk) throw new MountsError(`no route for task_type '${taskType}' (have: ${Object.keys(m.routes).join(", ")}).`);
  const byClass = byRisk[risk];
  if (!byClass) throw new MountsError(`no route for task_type '${taskType}' at risk '${risk}' (have: ${Object.keys(byRisk).join(", ")}).`);
  const exact = byClass[taskClass];
  if (exact) return { mount: exact, requestedClass: taskClass, resolvedClass: taskClass, fellBackToDefault: false };
  const fallback = byClass[DEFAULT_TASK_CLASS];
  if (!fallback) {
    // Unreachable for any table that passed validateMounts (parseRiskCell requires
    // this row) — guarded anyway so a hand-built Mounts (a test fixture bypassing
    // validateMounts) fails loud instead of returning undefined.
    throw new MountsError(
      `no route for task_type '${taskType}' at risk '${risk}' class '${taskClass}', and no '${DEFAULT_TASK_CLASS}' fallback either (have: ${Object.keys(byClass).join(", ")}).`,
    );
  }
  return { mount: fallback, requestedClass: taskClass, resolvedClass: DEFAULT_TASK_CLASS, fellBackToDefault: true };
}
