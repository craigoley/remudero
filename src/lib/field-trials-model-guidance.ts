/**
 * lib/field-trials-model-guidance.ts — W1-T10878: THE SITE'S PER-MODEL GUIDANCE, GENERATED FROM WHAT THE ROUTER DOES.
 *
 * {@link buildModelGuidance} turns the routing table, the guardrail family and the model-attributable units of the
 * consenting sources into one `model-guidance-v1` release for the site. It is a judgement about operation, never a
 * controlled result, and `evidence` says so.
 *
 * DISCLOSURE (level B). Work and guardrails are named only through lib/public-model-vocabulary.ts. A rate and its
 * interval are computed here from exact counts and leave as whole percents beside a count BUCKET; a category with fewer
 * than {@link SITE_MIN_CELL} units is dropped and only counted. Every text passes {@link lintPublicCopy}; a failure
 * withholds that model's card and never the release. A model of lib/withheld-models.ts is left out without a mention.
 *
 * COPY. The owner's published text is the source of truth: it is carried unless the model is new, or its status or
 * categories changed, and only then is it written anew, from {@link GUIDANCE_SENTENCES} alone (W1-T20543): a small model that
 * wrote these texts said that a model "routes" or "measures" work. Core stamps `stagedBy` and `stagedAt` and never a review.
 * Falsifier: test/routing/core-generates-model-guidance-for-the-site.test.ts.
 */
import { fixedClock } from "./clock.js";
import type { WorkerProviderId } from "./config-schema.js";
import { SITE_MIN_CELL, SITE_SAFE_ID_RE } from "./field-trials-field-note.js";
import { wilsonInterval } from "./model-drift.js";
import { claudeCandidatesFrom, claudeModelDisplayName, subscriptionOnlyModel, type Mount, type Mounts } from "./mounts.js";
import { PUBLIC_CATEGORIES, PUBLIC_GUARDRAIL_CLASSES, publicCategoryOfLane, publicGuardrailClassOf, type GuardrailSignal,
  type PublicCategory, type PublicGuardrailClass } from "./public-model-vocabulary.js";
import { namesWithheldModel } from "./withheld-models.js";
import { OPENWEIGHT_RESPONSE_FORMATS, OPENWEIGHT_TEMPERATURE } from "./worker-provider.js";

export const MODEL_GUIDANCE_SCHEMA = "model-guidance-v1" as const;
export const GUIDANCE_STAGED_BY = "field-trials-collector" as const;
/** PINNED CONTRACT (model-guidance-v1): the site validator's ceilings. */
const MODEL_LIMIT = 16, CHANGE_LIMIT = 24, CLASS_LIMIT = 6, CAUTION_LIMIT = 3, ROLE_CHARS = 140, CAUTION_CHARS = 200;
const WILSON_95_Z = 1.959963984540054;

export type GuidanceStatus = "routed" | "measuring" | "fallback" | "retired";
const STATUS_ORDER: readonly GuidanceStatus[] = ["routed", "measuring", "fallback", "retired"];

export interface GuidanceCell {
  category: PublicCategory;
  nBucket: "10-49" | "50-199" | "200-999" | "1000+";
  attributableSuccessPct: number;
  ciLowerPct: number;
  ciUpperPct: number;
  interval: "wilson-95";
  latencyP50Bucket: "<10s" | "10-60s" | "1-5m" | "5-20m" | ">20m";
  costPerAcceptedBucket: "<$0.01" | "$0.01-0.10" | "$0.10-1" | "$1-5" | ">$5" | null;
}

export interface GuidanceCopy { role: string; cautions: string[] }

export interface GuidanceModel extends GuidanceCopy {
  modelId: string;
  displayName: string;
  vendor: string;
  status: GuidanceStatus;
  suitedCategories: PublicCategory[];
  guardrails: PublicGuardrailClass[];
  cells: GuidanceCell[];
  suppressedCells: number;
  guardrailFires: { guardrailClass: PublicGuardrailClass; rateBucket: "rare" | "occasional" | "frequent" }[];
  evidenceRef: string | null;
}

export interface GuidanceChange { date: string; modelId: string; category: PublicCategory; change: "now-leads" | "no-longer-leads" | "added" | "retired" }

export interface ModelGuidance {
  schema: typeof MODEL_GUIDANCE_SCHEMA;
  releaseId: string;
  status: "published";
  publicationScope: "public-opt-in";
  evidence: "operating-judgment";
  windowStart: string;
  windowEnd: string;
  asOf: string;
  stagedBy: typeof GUIDANCE_STAGED_BY;
  stagedAt: string;
  publishedAt: string;
  consentRegistryRevision: string;
  sourceRepos: string[];
  routerRevision: string;
  sourceDigest: string;
  license: "CC-BY-4.0";
  models: GuidanceModel[];
  changes: GuidanceChange[];
}

/** One model-attributable unit: a TASK for repository-change, a CALL for every other category. */
export interface GuidanceUnit {
  modelId: string;
  category: PublicCategory;
  success: boolean;
  latencyMs: number | null;
  /** Observed (API-billed) dollars; null when the cost is notional or was not recorded. */
  costUsd: number | null;
}

/** A model a bake-off or a randomized trial measures on one kind of work. */
export interface GuidanceArm { modelId: string; category: PublicCategory; provider: WorkerProviderId }

/** The W1-T10877 family, or one rebuilt from the consenting sources alone. */
export type GuidanceGuardrails = Readonly<Record<string, { cells: { modelId: string; category: PublicCategory;
  guardrailClass: PublicGuardrailClass; opportunities: number; fires: number } }>>;

/** `work` is what the role sentence speaks of: the trial's work for a measuring model, else every suited category. */
export interface CopyRequest { modelId: string; status: GuidanceStatus; work: readonly PublicCategory[]; guardrails: readonly PublicGuardrailClass[] }
/** `leftOut` names each status, kind of work or check that has no fixed sentence. */
export type GuidanceCopyWriter = (request: CopyRequest) => { role?: string; cautions?: string[]; leftOut?: string[] } | null;

export interface ModelGuidanceInput {
  releaseId: string;
  windowStart: string;
  windowEnd: string;
  /** The pass's own time; stamped as stagedAt and publishedAt. */
  nowIso: string;
  consentRegistryRevision: string;
  sourceRepos: readonly string[];
  /** SHA-256 of the routing table's bytes that `mounts` was parsed from. */
  routerRevision: string;
  sourceDigest: string;
  mounts: Mounts;
  arms: readonly GuidanceArm[];
  units: readonly GuidanceUnit[];
  guardrails: GuidanceGuardrails;
  /** The routing table's versions, oldest first; the first is the one in force when the window opened. */
  history: readonly { at: string; mounts: Mounts }[];
  /** The site's current data/model-guidance.json, or null when it has published none. */
  published: unknown;
  /** Absent, {@link fixedGuidanceCopy}. */
  writeCopy?: GuidanceCopyWriter;
  withheldModel?: (text: string) => boolean;
}

/** What happened to one model's text; the PR body says it and the private refresh row records it. */
export interface GuidanceCopyOutcome { modelId: string; copy: "carried" | "written" | "withheld"; reason?: string; leftOut?: string[] }

export type ModelGuidanceResult =
  | { state: "candidate"; guidance: ModelGuidance; copy: GuidanceCopyOutcome[]; overLimit: number }
  | { state: "withheld"; reason: string; copy?: GuidanceCopyOutcome[] };

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/**
 * The internal lane names no public text may carry. Lanes spelled as ordinary words (review, reviewer, fix, triage) are
 * left out: the contract's own published copy says "implementer and reviewer".
 */
export const INTERNAL_LANE_NAMES = ["run-task", "step-up", "risk-judge", "ci-judge", "refresh-judge", "verify-human-judge",
  "escalation-judge", "fix-progress-judge", "machine-filing-judge", "risk-second-opinion", "feedback-summary",
  "escalation-summary", "inbox-draft", "worker-smoke", "recon", "daemon"] as const;
export const RANKING_RE = /\b(?:best|worst|beats?|winners?|outperform(?:s|ed|ing)?|(?:faster|cheaper|better|worse)\s+than|top)\b|#1/i;
export const INTERNAL_RE = new RegExp(["RMD_", "mounts", "\\.yaml", "W1-T", "PORTAL-T", "ladder", "auction", "propensity", "prompt",
  ...INTERNAL_LANE_NAMES.map((lane) => `\\b${lane.replaceAll("-", "[-_ ]")}\\b`)].join("|"), "i");

/**
 * PINNED CONTRACT (model-guidance-v1): the site's own refused words (its lib/model-guidance.ts). It finds them anywhere in a
 * text, also inside another word, and then refuses the whole release. A word it adds later costs one card: see siteAccepted
 * in field-trials-site-import.ts.
 */
export const SITE_RANKING_WORDS = ["best", "worst", "beats", "winner", "outperforms", "faster than", "cheaper than", "better than",
  "worse than", "#1"] as const;
export const SITE_INTERNAL_WORDS = ["rmd_", "mounts", ".yaml", "w1-t", "portal-t", "run-task", "inbox-draft", "risk-judge", "ci-judge",
  "escalation", "verify-human", "triage-judge", "ladder", "auction", "propensity", "prompt"] as const;

/** The word that {@link lintPublicCopy} refuses a text for, or undefined. */
export function refusedPublicWord(value: string): { reason: "ranking-word" | "internal-token"; word: string } | undefined {
  const text = value.toLowerCase().replace(/\s+/g, " ");
  const ranking = SITE_RANKING_WORDS.find((word) => text.includes(word)) ?? RANKING_RE.exec(value)?.[0];
  if (ranking !== undefined) return { reason: "ranking-word", word: ranking };
  const internal = SITE_INTERNAL_WORDS.find((word) => text.includes(word)) ?? INTERNAL_RE.exec(value)?.[0];
  return internal === undefined ? undefined : { reason: "internal-token", word: internal };
}

/** Why a public string may not be published, or null. A display name may hold digits, because model names carry versions. */
export function lintPublicCopy(value: string, kind: "text" | "display-name" = "text"): string | null {
  if (value.trim() === "" || /\p{Cc}/u.test(value)) return "empty-or-control-character";
  if (kind === "text" ? /\p{N}/u.test(value) : value.includes("%")) return kind === "text" ? "digit" : "percent";
  return refusedPublicWord(value)?.reason ?? null;
}

/** A copy object of the contract's shape, or null; its words are judged by {@link lintPublicCopy}. */
function copyOf(value: unknown): GuidanceCopy | null {
  const { role, cautions } = record(value) ?? {};
  const said = (text: unknown, limit: number): text is string => typeof text === "string" && text.trim() !== "" && text.length <= limit;
  return said(role, ROLE_CHARS) && Array.isArray(cautions) && cautions.length >= 1 && cautions.length <= CAUTION_LIMIT
    && cautions.every((caution) => said(caution, CAUTION_CHARS)) ? { role, cautions } : null;
}

const VENDORS: readonly (readonly [RegExp, string])[] = [[/^claude-/, "Anthropic"], [/^gpt-/, "OpenAI"], [/^deepseek-/i, "DeepSeek"],
  [/^kimi-/i, "Moonshot AI"]];

/** The id the contract publishes: the routing table spells a Claude release `claude-sonnet-5-5`, the site `claude-sonnet-5.5`. */
export function publicModelId(modelId: string): string {
  return modelId.replace(/^(claude-[a-z]+-\d+)-(\d{1,2})(?=-|$)/, "$1.$2");
}

/** The public name and vendor of a routed model id; undefined for a family this table does not name, which is then not published. */
export function publicModelName(modelId: string): { displayName: string; vendor: string } | undefined {
  const vendor = VENDORS.find(([family]) => family.test(modelId))?.[1];
  if (vendor === undefined) return undefined;
  const claude = claudeModelDisplayName(modelId);
  if (claude !== undefined) return { displayName: `Claude ${claude}`, vendor };
  const capital = (word: string) => word.slice(0, 1).toUpperCase() + word.slice(1);
  const [family, version = "", ...rest] = modelId.split("-");
  return { vendor, displayName: family === "gpt" ? [`GPT-${version.toUpperCase()}`, ...rest.map(capital)].join(" ")
    : [family!, version, ...rest].map(capital).join(" ") };
}

export interface RoutingPosition { modelId: string; category: PublicCategory; lead: boolean; provider: WorkerProviderId; highRiskOnly: boolean }

/** The candidates one mount is served by, one list per provider, preferred first; `tied` when headroom alone decides. */
function candidatesOf(mounts: Mounts, lane: string, mount: Mount): { lists: { provider: WorkerProviderId; models: string[] }[]; tied: boolean } {
  const caps = mounts.capabilities;
  const capability = caps?.claude[mount.model] ?? "";
  const claude = claudeCandidatesFrom(mount.model, caps);
  const lists = {
    claude: { provider: "claude" as const, models: claude.length > 0 ? claude : [mount.model] },
    codex: { provider: "codex" as const, models: caps?.codex[capability]?.[mount.effort] ?? [] },
    cash: { provider: "cash" as const, models: (caps?.cash ?? caps?.openweight)?.[capability]?.[mount.effort] ?? [] },
  };
  if (mount.provider !== undefined) return { lists: [lists[mount.provider === "openweight" ? "cash" : mount.provider]], tied: false };
  const preferred = (caps?.rolePreference as Record<string, "claude" | "codex"> | undefined)?.[lane] ?? caps?.providerPreference?.[capability];
  return { lists: preferred === "codex" ? [lists.codex, lists.claude] : [lists.claude, lists.codex], tied: preferred === undefined };
}

/** Every lead and backup position the routing table gives a model on work with a public category, in table order. */
export function routingPositions(mounts: Mounts): RoutingPosition[] {
  const rows: [string, Mount][] = [
    ...Object.entries(mounts.routes).flatMap(([lane, byRisk]) => Object.values(byRisk).flatMap((byClass) =>
      Object.values(byClass).map((mount): [string, Mount] => [lane, mount]))),
    ...Object.entries(mounts.synthesis),
    // The standalone mount rows (step_up, reviewer judges, summaries): each is keyed by its own lane name.
    ...Object.entries(mounts).filter((entry): entry is [string, Mount] => typeof record(entry[1])?.model === "string"),
  ];
  const positions = new Map<string, RoutingPosition>();
  for (const [lane, mount] of rows) {
    const category = publicCategoryOfLane(lane);
    if (category === null) continue;
    const { lists, tied } = candidatesOf(mounts, lane, mount);
    const highRiskOnly = subscriptionOnlyModel(mounts.capabilities, mount.model);
    lists.filter((list) => list.models.length > 0).forEach(({ provider, models }, order) => models.forEach((modelId, index) => {
      const key = JSON.stringify([modelId, category, provider]);
      const prior = positions.get(key);
      positions.set(key, { modelId, category, provider, lead: prior?.lead === true || (index === 0 && (tied || order === 0)),
        highRiskOnly: prior?.highRiskOnly === true || highRiskOnly });
    }));
  }
  return [...positions.values()];
}

/** The mechanisms each provider's adapter applies to every call, whatever the work. */
const PROVIDER_MECHANISMS: Readonly<Record<WorkerProviderId, readonly GuardrailSignal[]>> = {
  claude: ["output-retention"],
  codex: ["output-retention", "served-model-unnamed"],
  cash: ["truncated-reply", "fit-refused", "served-model-unnamed", "budget-refusal"],
  openweight: [],
};
/** The mechanisms a kind of work adds. */
const CATEGORY_MECHANISMS: Partial<Record<PublicCategory, readonly GuardrailSignal[]>> = {
  "long-context-drafting": ["draft-contract-dirty", "relint-used"], "short-judgment": ["judge-retry"],
};

/** The public classes of every mechanism in force for a model, in contract order. */
function mechanismClasses(modelId: string, held: readonly Pick<RoutingPosition, "category" | "provider" | "highRiskOnly">[]): PublicGuardrailClass[] {
  const cash = held.some(({ provider }) => provider === "cash");
  const signals: GuardrailSignal[] = [
    ...held.flatMap(({ provider, category }) => [...PROVIDER_MECHANISMS[provider], ...CATEGORY_MECHANISMS[category] ?? []]),
    ...(cash && typeof OPENWEIGHT_TEMPERATURE[modelId] === "number" ? ["temperature-pin" as const] : []),
    ...(cash && (OPENWEIGHT_RESPONSE_FORMATS[modelId]?.length ?? 0) > 0 ? ["format-refused" as const] : []),
    ...(held.some(({ highRiskOnly }) => highRiskOnly) ? ["subscription-only-refusal" as const] : []),
  ];
  const classes = new Set(signals.map((signal) => publicGuardrailClassOf(signal)));
  return PUBLIC_GUARDRAIL_CLASSES.filter((cls) => classes.has(cls));
}

const nBucketOf = (n: number): GuidanceCell["nBucket"] => n < 50 ? "10-49" : n < 200 ? "50-199" : n < 1000 ? "200-999" : "1000+";
const latencyBucketOf = (ms: number): GuidanceCell["latencyP50Bucket"] =>
  ms < 10_000 ? "<10s" : ms < 60_000 ? "10-60s" : ms < 300_000 ? "1-5m" : ms <= 1_200_000 ? "5-20m" : ">20m";
const costBucketOf = (usd: number): GuidanceCell["costPerAcceptedBucket"] =>
  usd < 0.01 ? "<$0.01" : usd < 0.1 ? "$0.01-0.10" : usd < 1 ? "$0.10-1" : usd <= 5 ? "$1-5" : ">$5";

/** One published cell; null when too few units, or too few recorded durations, stand behind it. */
export function guidanceCell(category: PublicCategory, units: readonly GuidanceUnit[]): GuidanceCell | null {
  const latencies = units.flatMap(({ latencyMs }) => latencyMs ?? []).sort((a, b) => a - b);
  // No unit has more than one duration, so this holds back a cell of too few units as well.
  if (latencies.length < SITE_MIN_CELL) return null;
  const accepted = units.filter((unit) => unit.success).length;
  const { lower, upper } = wilsonInterval(accepted, units.length, WILSON_95_Z);
  // Rounding alone may not reach an end: a Wilson bound never does, and a rate does only when every unit agrees.
  const percent = (share: number, least = 0, most = 100) => Math.min(most, Math.max(least, Math.round(share * 100)));
  const spent = units.reduce<number | null>((sum, { costUsd }) => sum === null || costUsd === null ? null : sum + costUsd, 0);
  return { category, nBucket: nBucketOf(units.length), attributableSuccessPct: percent(accepted / units.length, Math.min(accepted, 1), accepted === units.length ? 100 : 99), ciLowerPct: percent(lower, 0, 99),
    ciUpperPct: percent(upper, 1), interval: "wilson-95", latencyP50Bucket: latencyBucketOf(latencies[Math.floor((latencies.length - 1) / 2)]!),
    costPerAcceptedBucket: spent === null || accepted === 0 ? null : costBucketOf(spent / accepted) };
}

/** Each lead gained or lost between two successive versions of the routing table, newest first. */
export function leadChanges(history: ModelGuidanceInput["history"]): GuidanceChange[] {
  const leads = history.map(({ at, mounts }) => ({ date: at.slice(0, 10),
    held: new Map(routingPositions(mounts).filter(({ lead }) => lead).map((position) => [`${position.modelId}|${position.category}`, position])) }));
  return leads.slice(1).flatMap(({ date, held }, index) => {
    const before = leads[index]!.held;
    const moved = (from: typeof held, to: typeof held, change: GuidanceChange["change"]) => [...to].filter(([key]) => !from.has(key))
      .map(([, { modelId, category }]): GuidanceChange => ({ date, modelId, category, change }));
    return [...moved(before, held, "now-leads"), ...moved(held, before, "no-longer-leads")];
  }).reverse();
}

/** The fixed sentences. A missing entry leaves its part out of the text; nothing else may fill it. */
export interface GuidanceSentences {
  role: Partial<Record<GuidanceStatus, (work: string) => string>>;
  work: Partial<Record<PublicCategory, string>>;
  /** In the order they are chosen: a card has room for three, so what holds for every repository change comes late. */
  checks: Partial<Record<PublicGuardrailClass, string>>;
}

export const GUIDANCE_SENTENCES = {
  role: {
    routed: (work) => `Our router can give it ${work}.`,
    measuring: (work) => `We are comparing it with other models on ${work}.`,
    fallback: (work) => `It stands by as a backup for ${work}.`,
    retired: (work) => `Our router no longer uses it. It took ${work}.`,
  },
  work: {
    "repository-change": "repository changes", "code-review": "code reviews", "short-judgment": "short judgments", summarization: "summaries",
    "long-context-drafting": "long drafts", "diagnosis-triage": "problem diagnosis",
  },
  checks: {
    "bounded-retry-then-escalate": "It gets a limited number of new tries, and then the work goes elsewhere.",
    "schema-validated-output": "We check that a structured answer has the form we asked for.",
    "output-cap-truncation-check": "We check that its output was not cut off.",
    "served-model-verification": "We check that each answer names the model that gave it.",
    "context-and-rate-fit": "We do not send it work that is too long for it or over its rate limit.",
    "deterministic-sampling": "We fix its sampling settings, so that its answers vary less.",
    "per-lane-budget-cap": "Each kind of work has its own spending limit.",
    "independent-model-review": "A separate review checks each change before it merges.",
    "executable-acceptance-checks": "Each change must pass the checks that its task names.",
    "strongest-model-for-high-risk": "It is one of the models that take our high-risk work.",
  },
} as const satisfies { role: Required<GuidanceSentences["role"]>; work: Required<GuidanceSentences["work"]>; checks: Required<GuidanceSentences["checks"]> };

/** One card's text, from the fixed sentences alone. */
export function fixedGuidanceCopy({ status, work, guardrails }: CopyRequest, sentences: GuidanceSentences = GUIDANCE_SENTENCES) {
  const named = work.flatMap((category) => sentences.work[category] ?? []);
  const list = named.length < 2 ? named.join("") : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
  const cautions = (Object.keys(sentences.checks) as PublicGuardrailClass[]).filter((cls) => guardrails.includes(cls))
    .flatMap((cls) => sentences.checks[cls] ?? []).slice(0, CAUTION_LIMIT);
  return { role: list === "" ? undefined : sentences.role[status]?.(list), cautions, leftOut: [...(sentences.role[status] ? [] : [status]),
    ...work.filter((category) => sentences.work[category] === undefined), ...guardrails.filter((cls) => sentences.checks[cls] === undefined)] };
}

interface PublishedCard { status: unknown; suited: string; copy: unknown }

/** The owner's published cards by model id, or a reason. Null, the site's "nothing published", is no cards. */
function publishedCards(published: unknown): Map<string, PublishedCard> | string {
  if (published === null) return new Map();
  const models = record(published)?.models;
  if (record(published)?.schema !== MODEL_GUIDANCE_SCHEMA || !Array.isArray(models)) return "published-guidance-invalid";
  return new Map(models.flatMap((entry) => {
    const card = record(entry);
    return typeof card?.modelId === "string" ? [[card.modelId, { status: card.status, copy: { role: card.role, cautions: card.cautions },
      suited: JSON.stringify(Array.isArray(card.suitedCategories) ? [...card.suitedCategories].sort() : null) }]] : [];
  }));
}

/** Build the candidate. Nothing leaves the process. */
export async function buildModelGuidance(input: ModelGuidanceInput): Promise<ModelGuidanceResult> {
  const withheldModel = input.withheldModel ?? namesWithheldModel;
  const prior = publishedCards(input.published);
  if (typeof prior === "string") return { state: "withheld", reason: prior };
  const publishable = ({ modelId }: { modelId: string }) => SITE_SAFE_ID_RE.test(modelId) && !withheldModel(modelId);
  const positions = routingPositions(input.mounts).filter(publishable);
  const arms = input.arms.filter(publishable);
  const units = new Map<string, Map<PublicCategory, GuidanceUnit[]>>();
  for (const unit of input.units.filter(publishable)) {
    const byCategory = units.get(unit.modelId) ?? new Map<PublicCategory, GuidanceUnit[]>();
    units.set(unit.modelId, byCategory);
    const members = byCategory.get(unit.category);
    if (members === undefined) byCategory.set(unit.category, [unit]);
    else members.push(unit);
  }
  const fires = new Map<string, { opportunities: number; fires: number }>();
  for (const { cells } of Object.values(input.guardrails)) {
    const key = `${cells.modelId}|${cells.guardrailClass}`, total = fires.get(key) ?? { opportunities: 0, fires: 0 };
    fires.set(key, { opportunities: total.opportunities + cells.opportunities, fires: total.fires + cells.fires });
  }
  const ranked = [...new Set([...positions, ...arms].map(({ modelId }) => modelId).concat([...units.keys()].sort()))].flatMap((modelId) => {
    const held = positions.filter((position) => position.modelId === modelId);
    const measured = arms.filter((arm) => arm.modelId === modelId).map((arm) => ({ ...arm, highRiskOnly: false }));
    const observed = PUBLIC_CATEGORIES.flatMap((category) => {
      const members = units.get(modelId)?.get(category);
      return members === undefined ? [] : [{ category, cell: guidanceCell(category, members) }];
    });
    const cells = observed.flatMap(({ cell }) => cell ?? []);
    const status: GuidanceStatus = held.some(({ lead }) => lead) ? "routed" : measured.length > 0 ? "measuring" : held.length > 0 ? "fallback" : "retired";
    if (status === "retired" && cells.length === 0) return [];
    // A trial's work is what a measuring model is shown for; a routed or fallback model is shown only for what it holds.
    const basis = status === "measuring" ? [...held, ...measured] : held;
    const suited = new Set((status === "retired" ? cells : basis).map(({ category }) => category));
    const rate = (cls: PublicGuardrailClass) => { const seen = fires.get(`${modelId}|${cls}`); return seen ? seen.fires / seen.opportunities : 0; };
    const mechanisms = status === "retired" ? PUBLIC_GUARDRAIL_CLASSES.filter((cls) => fires.has(`${modelId}|${cls}`)) : mechanismClasses(modelId, basis);
    // The first two classes belong to every repository-change route and never fire. The rate decides which six are kept;
    // the contract's own fixture lists the kept ones in contract order.
    const guardrails = [...(suited.has("repository-change") ? PUBLIC_GUARDRAIL_CLASSES.slice(0, 2) : []), ...mechanisms]
      .sort((a, b) => rate(b) - rate(a) || PUBLIC_GUARDRAIL_CLASSES.indexOf(a) - PUBLIC_GUARDRAIL_CLASSES.indexOf(b)).slice(0, CLASS_LIMIT)
      .sort((a, b) => PUBLIC_GUARDRAIL_CLASSES.indexOf(a) - PUBLIC_GUARDRAIL_CLASSES.indexOf(b));
    const suitedCategories = PUBLIC_CATEGORIES.filter((category) => suited.has(category));
    const work = status === "measuring" ? suitedCategories.filter((category) => measured.some((arm) => arm.category === category)) : suitedCategories;
    return [{ modelId, status, cells, guardrails, work, suitedCategories,
      suppressedCells: observed.length - cells.length,
      guardrailFires: guardrails.flatMap((guardrailClass): GuidanceModel["guardrailFires"] => {
        if ((fires.get(`${modelId}|${guardrailClass}`)?.opportunities ?? 0) < SITE_MIN_CELL) return [];
        return [{ guardrailClass, rateBucket: rate(guardrailClass) < 0.01 ? "rare" : rate(guardrailClass) <= 0.05 ? "occasional" : "frequent" }];
      }) }];
  }).sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || b.cells.length - a.cells.length);

  const models: GuidanceModel[] = [], copy: GuidanceCopyOutcome[] = [];
  for (const card of ranked.slice(0, MODEL_LIMIT)) {
    const modelId = publicModelId(card.modelId);
    const name = publicModelName(card.modelId);
    if (name === undefined || card.guardrails.length === 0) {
      copy.push({ modelId, copy: "withheld", reason: name === undefined ? "vendor-not-named" : "no-guardrail-observed" });
      continue;
    }
    const before = prior.get(modelId);
    const carried = before !== undefined && before.status === card.status && before.suited === JSON.stringify([...card.suitedCategories].sort());
    const written = carried ? null : (input.writeCopy ?? fixedGuidanceCopy)({ modelId, status: card.status, work: card.work, guardrails: card.guardrails });
    const leftOut = written?.leftOut?.length ? { leftOut: written.leftOut } : {};
    const withhold = (reason: string) => { copy.push({ modelId, copy: "withheld", reason, ...leftOut }); };
    const text = copyOf(carried ? before.copy : written);
    const strings = text === null ? [] : [name.vendor, text.role, ...text.cautions];
    const fault = text === null ? "copy-shape" : lintPublicCopy(name.displayName, "display-name")
      ?? strings.map((value) => lintPublicCopy(value) ?? (withheldModel(value) ? "withheld-model" : null)).find((reason) => reason !== null);
    if (text === null || fault) {
      // The word goes to the private refresh row only, so that nobody has to guess it.
      const word = [name.displayName, ...strings].map(refusedPublicWord).find((refused) => refused?.reason === fault)?.word;
      withhold(`copy-lint: ${fault}${word === undefined ? "" : ` (${word})`}`);
      continue;
    }
    copy.push({ modelId, copy: carried ? "carried" : "written", ...leftOut });
    models.push({ modelId, displayName: name.displayName, vendor: name.vendor, status: card.status, role: text.role, suitedCategories: card.suitedCategories,
      guardrails: card.guardrails, cautions: text.cautions, cells: card.cells, suppressedCells: card.suppressedCells,
      guardrailFires: card.guardrailFires, evidenceRef: null });
  }
  if (models.length === 0) return { state: "withheld", reason: "no-publishable-card", copy };
  const shown = new Set(models.map(({ modelId }) => modelId));
  const stagedAt = fixedClock(Date.parse(input.nowIso)).iso();
  return { state: "candidate", copy, overLimit: Math.max(0, ranked.length - MODEL_LIMIT), guidance: { schema: MODEL_GUIDANCE_SCHEMA,
    releaseId: input.releaseId, status: "published", publicationScope: "public-opt-in", evidence: "operating-judgment",
    windowStart: input.windowStart, windowEnd: input.windowEnd, asOf: input.windowEnd, stagedBy: GUIDANCE_STAGED_BY, stagedAt, publishedAt: stagedAt,
    consentRegistryRevision: input.consentRegistryRevision, sourceRepos: [...input.sourceRepos], routerRevision: input.routerRevision,
    sourceDigest: input.sourceDigest, license: "CC-BY-4.0", models,
    // A change names only a model this release has a card for.
    changes: leadChanges(input.history).map((change) => ({ ...change, modelId: publicModelId(change.modelId) }))
      .filter(({ modelId }) => shown.has(modelId)).slice(0, CHANGE_LIMIT) } };
}
