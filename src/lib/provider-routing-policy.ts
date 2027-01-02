/**
 * Live, state-resident provider-routing policy.
 *
 * The host config remains the durable authority. An override may narrow its provider set and
 * temporarily tune selection, but it cannot add an unconfigured provider, bypass capacity
 * readability/reserve, or survive beyond the bounded expiry recorded with it.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { systemClock } from "./clock.js";
import { enabledWorkerProviders, isWorkerProviderId, WORKER_PROVIDER_IDS, type Config, type WorkerProviderId } from "./config.js";
import { buildDefaultHeadroomPolicy, headroomPolicyFromCurve, type HeadroomPolicy } from "./headroom.js";
import type { PreferenceCohort } from "./mounts.js";
import type { TaskRisk } from "./plan.js";
import { loadPolicy, policyPath } from "./policy.js";
import {
  ProviderCapacityBlockedError,
  providerEligibility,
  selectWorkerProvider,
  windowReserveCeiling,
  type ProviderCapacity,
  type ProviderHeadroomTiming,
  type CodexModelPreference,
  type ProviderSelection,
  type RoutingDrawSeed,
} from "./worker-provider.js";

export const PROVIDER_ROUTING_POLICY_VERSION = 2;

export function lostWorkerProviders(previous: readonly string[], current: readonly string[]): string[] {
  const available = new Set(current);
  return [...new Set(previous)].filter((provider) => !available.has(provider)).sort();
}

const LEGACY_PROVIDER_ROUTING_POLICY_VERSION = 1;
/** BACKSTOP: ordinary records are under 1 KiB; this caps hostile/corrupt state before parsing. */
export const MAX_PROVIDER_ROUTING_POLICY_BYTES = 16 * 1024;
/** PRIMARY CONTROL: every live override expires within one day even if no worker runs. */
export const MAX_PROVIDER_POLICY_OVERRIDE_MS = 24 * 60 * 60 * 1000;
/** PRIMARY CONTROL: an operator override cannot reserve more than half of either subscription. */
export const MAX_PROVIDER_POLICY_RESERVE_PERCENT = 50;

export type ProviderRoutingPreference = "automatic" | WorkerProviderId;
export type ProviderRoutingPolicyFallbackReason =
  | "unreadable"
  | "malformed"
  | "unsupported-version"
  | "expired"
  | "incompatible-with-config";

export interface ProviderPark {
  provider: WorkerProviderId;
  until: string;
}

export interface ProviderRoutingPolicyOverrideInput {
  enabledProviders: WorkerProviderId[];
  preference: ProviderRoutingPreference;
  reservePercent: number;
  parks: ProviderPark[];
  /** Omitted legacy payloads are equivalent to automatic model selection. */
  codexModelPreference?: CodexModelPreference | null;
  expiresAt: string;
}

type ValidatedProviderRoutingPolicyOverride = Omit<ProviderRoutingPolicyOverrideInput, "codexModelPreference"> & {
  codexModelPreference: CodexModelPreference | null;
};

export interface ProviderRoutingPolicyOverrideRecord extends ValidatedProviderRoutingPolicyOverride {
  version: number;
  writtenAt: string;
  writerFingerprint: string;
}

export interface CommittedProviderRoutingPolicy {
  enabledProviders: WorkerProviderId[];
  preference: "automatic";
  reservePercent: number;
  parks: [];
  codexModelPreference: null;
}

export interface EffectiveProviderRoutingPolicy {
  provenance: "default" | "overridden";
  committed: CommittedProviderRoutingPolicy;
  enabledProviders: WorkerProviderId[];
  /** Enabled providers after active parks are applied. Capacity readers consume this list. */
  routableProviders: WorkerProviderId[];
  preference: ProviderRoutingPreference;
  reservePercent: number;
  parks: ProviderPark[];
  codexModelPreference?: CodexModelPreference;
  overrideExpiresAt?: string;
  writtenAt?: string;
  writerFingerprint?: string;
  fallback?: { reason: ProviderRoutingPolicyFallbackReason };
}

export interface ProviderRoutingPolicyWriteDeps {
  config: Pick<Config, "workerProviders">;
  writerFingerprint: string;
  now?: () => number;
}

export interface ProviderRoutingPolicyReadDeps {
  now?: () => number;
  readFile?: (path: string, encoding: BufferEncoding) => string;
}

/** W1-T17796: `excluded` means the caller left the provider out on purpose, so its capacity was never judged. */
export type ProviderPreferenceBypassReason = "unreadable" | "below-reserve" | "refused-until-reset" | "excluded";

export interface ProviderRoutingPolicySelection {
  selection: ProviderSelection;
  preferenceBypass?: { provider: WorkerProviderId; reason: ProviderPreferenceBypassReason };
}

export class ProviderRoutingPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderRoutingPolicyError";
  }
}

export function providerRoutingPolicyOverridePath(root: string): string {
  return join(root, "state", "provider-routing-policy.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeWriterFingerprint(value: string): boolean {
  // Tailnet identity can authorize a HIGH-tier request without a bearer header. The shared
  // audit helper deliberately projects that case as this fixed sentinel; accept no other
  // free-form provenance so the state file remains safe to render and ledger.
  return value === "unknown" || /^[a-f0-9]{12}$/.test(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[], subject: string): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new ProviderRoutingPolicyError(`${subject} has unknown or missing keys`);
  }
}

function providerId(value: unknown): WorkerProviderId | undefined {
  return isWorkerProviderId(value) ? value : undefined;
}

function parseTime(value: unknown, field: string): number {
  if (typeof value !== "string") throw new ProviderRoutingPolicyError(`${field} must be an ISO timestamp`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    throw new ProviderRoutingPolicyError(`${field} must be a canonical ISO timestamp`);
  }
  return parsed;
}

function committedPolicy(config: Pick<Config, "workerProviders">): CommittedProviderRoutingPolicy {
  return {
    enabledProviders: [...enabledWorkerProviders(config)],
    preference: "automatic",
    reservePercent: config.workerProviders?.reservePercent ?? 5,
    parks: [],
    codexModelPreference: null,
  };
}

function defaultPolicy(
  committed: CommittedProviderRoutingPolicy,
  fallback?: ProviderRoutingPolicyFallbackReason,
): EffectiveProviderRoutingPolicy {
  return {
    provenance: "default",
    committed,
    enabledProviders: [...committed.enabledProviders],
    routableProviders: [...committed.enabledProviders],
    preference: "automatic",
    reservePercent: committed.reservePercent,
    parks: [],
    ...(fallback ? { fallback: { reason: fallback } } : {}),
  };
}

function validateInput(
  value: unknown,
  committed: CommittedProviderRoutingPolicy,
  nowMs: number,
): ValidatedProviderRoutingPolicyOverride {
  if (!isRecord(value)) throw new ProviderRoutingPolicyError("provider routing policy must be a JSON object");
  const inputKeys = Object.keys(value).sort();
  const legacyKeys = ["enabledProviders", "preference", "reservePercent", "parks", "expiresAt"].sort();
  const currentKeys = [...legacyKeys, "codexModelPreference"].sort();
  if (
    (inputKeys.length !== legacyKeys.length || inputKeys.some((key, index) => key !== legacyKeys[index])) &&
    (inputKeys.length !== currentKeys.length || inputKeys.some((key, index) => key !== currentKeys[index]))
  ) {
    throw new ProviderRoutingPolicyError("provider routing policy has unknown or missing keys");
  }

  if (!Array.isArray(value.enabledProviders) || value.enabledProviders.length === 0) {
    throw new ProviderRoutingPolicyError("enabledProviders must contain at least one provider");
  }
  const enabledProviders = value.enabledProviders.map(providerId);
  if (enabledProviders.some((provider) => !provider)) {
    throw new ProviderRoutingPolicyError(
      `enabledProviders accepts only ${WORKER_PROVIDER_IDS.map((provider) => JSON.stringify(provider)).join(", ")}`,
    );
  }
  const closedEnabled = enabledProviders as WorkerProviderId[];
  if (new Set(closedEnabled).size !== closedEnabled.length) {
    throw new ProviderRoutingPolicyError("enabledProviders contains a duplicate provider");
  }
  for (const provider of closedEnabled) {
    if (!committed.enabledProviders.includes(provider)) {
      throw new ProviderRoutingPolicyError(`${provider} is not enabled by the committed host config`);
    }
  }

  const preference = value.preference;
  const preferredProvider = providerId(preference);
  if (preference !== "automatic" && !preferredProvider) {
    throw new ProviderRoutingPolicyError(
      `preference must be "automatic" or one of ${WORKER_PROVIDER_IDS.map((provider) => JSON.stringify(provider)).join(", ")}`,
    );
  }
  if (preferredProvider && !closedEnabled.includes(preferredProvider)) {
    throw new ProviderRoutingPolicyError("preferred provider must be in enabledProviders");
  }

  const reservePercent = value.reservePercent;
  if (
    typeof reservePercent !== "number" ||
    !Number.isFinite(reservePercent) ||
    reservePercent < 0 ||
    reservePercent > MAX_PROVIDER_POLICY_RESERVE_PERCENT
  ) {
    throw new ProviderRoutingPolicyError(
      `reservePercent must be finite and between 0 and ${MAX_PROVIDER_POLICY_RESERVE_PERCENT}`,
    );
  }

  const expiresAtMs = parseTime(value.expiresAt, "expiresAt");
  if (expiresAtMs <= nowMs || expiresAtMs - nowMs > MAX_PROVIDER_POLICY_OVERRIDE_MS) {
    throw new ProviderRoutingPolicyError("expiresAt must be in the future and within the committed override bound");
  }

  if (!Array.isArray(value.parks)) throw new ProviderRoutingPolicyError("parks must be an array");
  const parks: ProviderPark[] = [];
  const parked = new Set<WorkerProviderId>();
  for (const candidate of value.parks) {
    if (!isRecord(candidate)) throw new ProviderRoutingPolicyError("each park must be a JSON object");
    exactKeys(candidate, ["provider", "until"], "provider park");
    const provider = providerId(candidate.provider);
    if (!provider || !closedEnabled.includes(provider)) {
      throw new ProviderRoutingPolicyError("parked provider must be in enabledProviders");
    }
    if (parked.has(provider)) throw new ProviderRoutingPolicyError("parks contains a duplicate provider");
    const untilMs = parseTime(candidate.until, "park until");
    if (untilMs <= nowMs || untilMs > expiresAtMs) {
      throw new ProviderRoutingPolicyError("park until must be in the future and no later than expiresAt");
    }
    parked.add(provider);
    parks.push({ provider, until: candidate.until as string });
  }
  const routableProviders = closedEnabled.filter((provider) => !parked.has(provider));
  if (routableProviders.length === 0) {
    throw new ProviderRoutingPolicyError("policy cannot park every enabled provider");
  }
  if (preferredProvider && !routableProviders.includes(preferredProvider)) {
    throw new ProviderRoutingPolicyError("preferred provider cannot be actively parked");
  }

  let codexModelPreference: CodexModelPreference | null = null;
  if (value.codexModelPreference !== null && value.codexModelPreference !== undefined) {
    if (!isRecord(value.codexModelPreference)) {
      throw new ProviderRoutingPolicyError("codexModelPreference must be a JSON object or null");
    }
    exactKeys(value.codexModelPreference, ["capability", "effort", "model"], "Codex model preference");
    const { capability, effort, model } = value.codexModelPreference;
    if (capability !== "economy" && capability !== "balanced" && capability !== "frontier") {
      throw new ProviderRoutingPolicyError("Codex model preference capability is invalid");
    }
    if (typeof effort !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(effort)) {
      throw new ProviderRoutingPolicyError("Codex model preference effort is invalid");
    }
    if (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,95}$/.test(model)) {
      throw new ProviderRoutingPolicyError("Codex model preference model is invalid");
    }
    if (!routableProviders.includes("codex")) {
      throw new ProviderRoutingPolicyError("Codex model preference requires Codex to be enabled and unparked");
    }
    codexModelPreference = { capability, effort, model };
  }

  return {
    enabledProviders: closedEnabled,
    preference: preference === "automatic" ? preference : preferredProvider!,
    reservePercent,
    parks,
    codexModelPreference,
    expiresAt: value.expiresAt as string,
  };
}

function validateRecord(
  value: unknown,
  committed: CommittedProviderRoutingPolicy,
): ProviderRoutingPolicyOverrideRecord {
  if (!isRecord(value)) throw new ProviderRoutingPolicyError("provider routing policy record must be a JSON object");
  if (value.version !== PROVIDER_ROUTING_POLICY_VERSION && value.version !== LEGACY_PROVIDER_ROUTING_POLICY_VERSION) {
    throw new ProviderRoutingPolicyError("unsupported provider routing policy version");
  }
  const legacy = value.version === LEGACY_PROVIDER_ROUTING_POLICY_VERSION;
  exactKeys(
    value,
    legacy
      ? ["version", "enabledProviders", "preference", "reservePercent", "parks", "expiresAt", "writtenAt", "writerFingerprint"]
      : ["version", "enabledProviders", "preference", "reservePercent", "parks", "codexModelPreference", "expiresAt", "writtenAt", "writerFingerprint"],
    "provider routing policy record",
  );
  const writtenAtMs = parseTime(value.writtenAt, "writtenAt");
  if (typeof value.writerFingerprint !== "string" || !isSafeWriterFingerprint(value.writerFingerprint)) {
    throw new ProviderRoutingPolicyError("writerFingerprint must be a redacted token fingerprint or unknown");
  }
  const parsed = validateInput(
    {
      enabledProviders: value.enabledProviders,
      preference: value.preference,
      reservePercent: value.reservePercent,
      parks: value.parks,
      codexModelPreference: legacy ? null : value.codexModelPreference,
      expiresAt: value.expiresAt,
    },
    committed,
    writtenAtMs,
  );
  const expiresAtMs = Date.parse(parsed.expiresAt);
  if (expiresAtMs - writtenAtMs > MAX_PROVIDER_POLICY_OVERRIDE_MS) {
    throw new ProviderRoutingPolicyError("stored override exceeds the committed lifetime bound");
  }
  return {
    version: PROVIDER_ROUTING_POLICY_VERSION,
    ...parsed,
    writtenAt: value.writtenAt as string,
    writerFingerprint: value.writerFingerprint,
  };
}

/** Validate and atomically write one time-bounded override under the shared state root. */
export function writeProviderRoutingPolicyOverride(
  root: string,
  input: ProviderRoutingPolicyOverrideInput,
  deps: ProviderRoutingPolicyWriteDeps,
): ProviderRoutingPolicyOverrideRecord {
  const nowMs = (deps.now ?? Date.now)();
  if (!Number.isFinite(nowMs)) throw new ProviderRoutingPolicyError("current time is invalid");
  if (!isSafeWriterFingerprint(deps.writerFingerprint)) {
    throw new ProviderRoutingPolicyError("writerFingerprint must be a redacted token fingerprint or unknown");
  }
  const parsed = validateInput(input, committedPolicy(deps.config), nowMs);
  const record: ProviderRoutingPolicyOverrideRecord = {
    version: PROVIDER_ROUTING_POLICY_VERSION,
    ...parsed,
    writtenAt: new Date(nowMs).toISOString(),
    writerFingerprint: deps.writerFingerprint,
  };
  const payload = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(payload) > MAX_PROVIDER_ROUTING_POLICY_BYTES) {
    throw new ProviderRoutingPolicyError("provider routing policy exceeds its fixed size bound");
  }
  const target = providerRoutingPolicyOverridePath(root);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, target);
    chmodSync(target, 0o600);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The original write failure is the useful diagnostic; temp cleanup is best effort.
    }
    throw error;
  }
  return record;
}

/** Clear an override. False means it was already absent or concurrently cleared. */
export function clearProviderRoutingPolicyOverride(root: string): boolean {
  try {
    unlinkSync(providerRoutingPolicyOverridePath(root));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Resolve current effective policy; every invalid state fails closed to the committed config. */
export function resolveProviderRoutingPolicy(
  root: string,
  config: Pick<Config, "workerProviders">,
  deps: ProviderRoutingPolicyReadDeps = {},
): EffectiveProviderRoutingPolicy {
  const committed = committedPolicy(config);
  const nowMs = (deps.now ?? Date.now)();
  let raw: string;
  try {
    raw = (deps.readFile ?? readFileSync)(providerRoutingPolicyOverridePath(root), "utf8");
  } catch (error) {
    // Preserve absent versus unreadable as distinct policy outcomes for the console and telemetry.
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? defaultPolicy(committed)
      : defaultPolicy(committed, "unreadable");
  }
  if (Buffer.byteLength(raw) > MAX_PROVIDER_ROUTING_POLICY_BYTES) return defaultPolicy(committed, "malformed");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A present but invalid JSON record is malformed, never equivalent to an absent override.
    return defaultPolicy(committed, "malformed");
  }
  if (
    isRecord(parsed) &&
    parsed.version !== PROVIDER_ROUTING_POLICY_VERSION &&
    parsed.version !== LEGACY_PROVIDER_ROUTING_POLICY_VERSION
  ) {
    return defaultPolicy(committed, "unsupported-version");
  }
  let record: ProviderRoutingPolicyOverrideRecord;
  try {
    record = validateRecord(parsed, committed);
  } catch (error) {
    // Preserve host-config incompatibility separately from all other malformed record failures.
    const message = error instanceof Error ? error.message : "";
    return defaultPolicy(
      committed,
      /committed host config/.test(message) ? "incompatible-with-config" : "malformed",
    );
  }
  if (nowMs >= Date.parse(record.expiresAt)) return defaultPolicy(committed, "expired");
  const activeParks = record.parks.filter((park) => nowMs < Date.parse(park.until));
  const parked = new Set(activeParks.map((park) => park.provider));
  const routableProviders = record.enabledProviders.filter((provider) => !parked.has(provider));
  if (routableProviders.length === 0) return defaultPolicy(committed, "malformed");
  const preference =
    record.preference !== "automatic" && !routableProviders.includes(record.preference)
      ? "automatic"
      : record.preference;
  return {
    provenance: "overridden",
    committed,
    enabledProviders: [...record.enabledProviders],
    routableProviders,
    preference,
    reservePercent: record.reservePercent,
    parks: activeParks,
    ...(record.codexModelPreference ? { codexModelPreference: { ...record.codexModelPreference } } : {}),
    overrideExpiresAt: record.expiresAt,
    writtenAt: record.writtenAt,
    writerFingerprint: record.writerFingerprint,
  };
}

/** W1-T14298: why a capability preference returned its spawn to the headroom auction. */
export type CapabilityPreferenceStandAside = "expiring-budget" | "cohort-headroom";

/** W1-T20385: what the build cohort is judged on beside the capacities: the declared sample, this build and its review queue. */
export interface PreferenceCohortInput {
  cohorts: Readonly<Record<string, PreferenceCohort>> | undefined;
  /** The task a build works on; absent for a spawn that is no build, which no cohort takes. */
  buildTaskId: string | undefined;
  /** Green pull requests that waited for a review when the build was let in; undefined when nobody could tell. */
  reviewsWaiting: number | undefined;
  /** The provider whose work this spawn continues, for a later turn of a build. */
  continues?: string;
  /** The opted-in live Claude draw that supplied this build's model and effort. */
  liveClaudeTrial?: string;
}

/** `stood-aside` and `not-sampled` are the two groups of builds that could move; any other word is why a build could not. */
export type PreferenceCohortOutcome = "stood-aside" | "not-sampled" | "continues-preferred" | "reviews-waiting" | "review-queue-unread" |
  "other-provider-excluded" | "other-provider-unread" | "other-provider-stale" | "other-provider-below-review-reserve";

export interface RoutedModelTrialPreference {
  id: string;
  outcome: "preferred" | "continuation" | "review-reserve-unconfigured" | SubscriptionReviewHold;
}

type SubscriptionReviewHold = Exclude<PreferenceCohortOutcome, "stood-aside" | "not-sampled" | "continues-preferred">;

/** A capability preference as a routing decision used it, on the assignment row: whether it governed, and what the cohort said. */
export interface RoutedCapabilityPreference {
  capability: string;
  provider: WorkerProviderId;
  stoodAside?: CapabilityPreferenceStandAside;
  cohort?: { id: string; outcome: PreferenceCohortOutcome };
}

/** Shared by cohort samples and live Claude draws, before either draw can influence routing. */
function subscriptionReviewHold(provider: WorkerProviderId, reserve: number, input: PreferenceCohortInput,
  budget: ExpiringBudgetInput, routable: readonly WorkerProviderId[]): SubscriptionReviewHold | undefined {
  if (input.reviewsWaiting === undefined) return "review-queue-unread";
  if (input.reviewsWaiting > 0) return "reviews-waiting";
  if (!routable.includes(provider) || budget.excludeProviders?.includes(provider)) return "other-provider-excluded";
  const capacity = budget.capacities.find((entry) => entry.provider === provider);
  if (capacity?.carriedForward !== undefined) return "other-provider-stale";
  // One rung whatever the reset: the room that ordinary work may spend in a window's last day is still the reviews' here.
  const verdict = capacity && providerEligibility(capacity, reserve,
    { nowMs: budget.timing?.nowMs ?? systemClock.now(), policy: [{ maxHoursToReset: Infinity, limitPct: 100 - reserve }] });
  if (verdict === undefined || verdict.reason === "unreadable") return "other-provider-unread";
  if (!verdict.eligible || verdict.lane !== undefined) return "other-provider-below-review-reserve";
  return undefined;
}

/** A declared cohort's answer for one build, or undefined when the cohort is off or the spawn is no build. Every doubt keeps the preference. */
function preferenceCohortDecision(cohort: PreferenceCohort | undefined, input: PreferenceCohortInput, preferred: WorkerProviderId,
  budget: ExpiringBudgetInput, routable: readonly WorkerProviderId[]): { id: string; outcome: PreferenceCohortOutcome } | undefined {
  if (cohort === undefined || cohort.share === 0 || input.buildTaskId === undefined) return undefined;
  const answer = (outcome: PreferenceCohortOutcome) => ({ id: cohort.id, outcome });
  // A later turn would start without the session that knows the work.
  if (input.continues === preferred) return answer("continues-preferred");
  const hold = subscriptionReviewHold(preferred === "claude" ? "codex" : "claude", cohort.reviewReservePercent, input, budget, routable);
  if (hold) return answer(hold);
  // The draw comes last, so that "not-sampled" names only builds that could have moved: the group to compare with.
  const draw = createHash("sha256").update(["preference-cohort/v1", cohort.id, input.buildTaskId].join("\0")).digest().readUInt32BE(0) / 0x1_0000_0000;
  return answer(draw < cohort.share ? "stood-aside" : "not-sampled");
}

/** W1-T14298: what a capability preference is judged against: this decision's capacities, exclusions and timing. */
export interface ExpiringBudgetInput {
  capacities: readonly ProviderCapacity[];
  timing?: ProviderHeadroomTiming;
  excludeProviders?: readonly WorkerProviderId[];
}

/**
 * W1-T14298: a subscription whose budget expires inside the reset curve's final rung. It must take work on its own
 * subscription headroom (credits are not expiring budget), and EVERY window it reports must have a readable reset on
 * a rung whose relaxed ceiling exceeds `100 - reserve` (W1-T14200's {@link windowReserveCeiling}). A five-hour
 * window always resets inside the rung, so it alone never qualifies; an unreadable reset never relaxes.
 */
function inFinalRungWithBudget(capacity: ProviderCapacity, reservePercent: number, timing: ProviderHeadroomTiming): boolean {
  const verdict = providerEligibility(capacity, reservePercent, timing);
  if (!verdict.eligible || verdict.lane !== undefined) return false;
  return capacity.windows.every((window) => windowReserveCeiling(window, reservePercent, timing) > 100 - reservePercent);
}

/** W1-T15449: one change of the learned reviewer at a risk level (lib/reviewer-accuracy-preference.ts writes it). */
export const LEARNED_REVIEWER_STEP = "review.reviewer.learned_preference" as const;

export type LearnedReviewers = Readonly<Partial<Record<TaskRisk, WorkerProviderId>>>;

/** What `rmd review` hands the router for one head: its task's risk and the learned reviewers. */
export interface ReviewerRiskPreference {
  risk: TaskRisk;
  learned: LearnedReviewers;
}

/** The learned reviewer per risk level, as that level's newest change row names it; a `to: null` row withdraws it. */
export function learnedReviewersFromRows(rows: ReadonlyArray<Record<string, unknown>>): LearnedReviewers {
  const learned: Partial<Record<TaskRisk, WorkerProviderId>> = {};
  const newestAt = new Map<TaskRisk, string>();
  for (const row of rows) {
    if (row.step !== LEARNED_REVIEWER_STEP || typeof row.risk !== "string") continue;
    const risk = row.risk as TaskRisk;
    const at = String(row.ts ?? row.at);
    if (at < (newestAt.get(risk) ?? "")) continue;
    newestAt.set(risk, at);
    if (isWorkerProviderId(row.to)) learned[risk] = row.to;
    else delete learned[risk];
  }
  return learned;
}

/**
 * An operator's explicit preference wins; only an `automatic` policy takes a declared one. W1-T12172: the worker
 * role's preference is applied before the capability's, so one role can prefer a provider while the other roles
 * that share its capability stay in the headroom auction. W1-T14298: a CAPABILITY preference stands aside, leaving
 * the policy automatic, while another routable, unexcluded provider is in its final rung with budget left.
 * W1-T15449: a reviewer given its task's risk and that level's learned provider takes it in place of the declared one.
 * W1-T20385: a capability preference also stands aside for a sampled build ({@link preferenceCohortDecision}).
 */
export function policyForCapability(
  policy: EffectiveProviderRoutingPolicy,
  capability: string | undefined,
  preferences: Record<string, WorkerProviderId> | undefined,
  role?: {
    role: string | undefined;
    preferences: Readonly<Record<string, WorkerProviderId | undefined>> | undefined;
    learned?: LearnedReviewers;
    risk?: TaskRisk;
  },
  budget?: ExpiringBudgetInput,
  cohort?: PreferenceCohortInput,
): {
  policy: EffectiveProviderRoutingPolicy;
  capabilityPreference?: RoutedCapabilityPreference;
  rolePreference?: { role: string; provider: WorkerProviderId };
  modelTrialPreference?: RoutedModelTrialPreference;
} {
  if (policy.preference !== "automatic") return { policy };
  const roleName = role?.role;
  const declared = roleName !== undefined && role?.preferences && Object.hasOwn(role.preferences, roleName)
    ? role.preferences[roleName] : undefined;
  const learned = roleName === "reviewer" && role?.risk !== undefined ? role.learned?.[role.risk] : undefined;
  const roleProvider = learned !== undefined && policy.routableProviders.includes(learned) ? learned : declared;
  if (roleName !== undefined && roleProvider !== undefined && policy.routableProviders.includes(roleProvider)) {
    return { policy: { ...policy, preference: roleProvider }, rolePreference: { role: roleName, provider: roleProvider } };
  }
  let modelTrialPreference: RoutedModelTrialPreference | undefined;
  if (cohort?.liveClaudeTrial && cohort.buildTaskId !== undefined && budget) {
    const reserve = cohort.cohorts?.[capability!]?.reviewReservePercent;
    const outcome = cohort.continues !== undefined ? "continuation" : reserve === undefined ? "review-reserve-unconfigured"
      : subscriptionReviewHold("claude", Math.max(reserve, policy.reservePercent), cohort, budget, policy.routableProviders) ?? "preferred";
    modelTrialPreference = { id: cohort.liveClaudeTrial, outcome };
    if (outcome === "preferred") return { policy: { ...policy, preference: "claude" }, modelTrialPreference };
  }
  const trial = modelTrialPreference ? { modelTrialPreference } : {};
  const provider = capability === undefined ? undefined : preferences?.[capability];
  if (provider === undefined || !policy.routableProviders.includes(provider)) return { policy, ...trial };
  const timing = budget?.timing;
  const expiring = timing !== undefined && budget!.capacities.some((other) => other.provider !== provider &&
    policy.routableProviders.includes(other.provider) && !budget!.excludeProviders?.includes(other.provider) &&
    inFinalRungWithBudget(other, policy.reservePercent, timing));
  if (expiring) return { policy, ...trial, capabilityPreference: { capability: capability!, provider, stoodAside: "expiring-budget" } };
  const decided = budget && cohort && preferenceCohortDecision(cohort.cohorts?.[capability!], cohort, provider, budget, policy.routableProviders);
  const recorded = { capability: capability!, provider, ...(decided ? { cohort: decided } : {}) };
  if (decided?.outcome === "stood-aside") return { policy, ...trial, capabilityPreference: { ...recorded, stoodAside: "cohort-headroom" } };
  return { policy: { ...policy, preference: provider }, ...trial, capabilityPreference: recorded };
}

/**
 * Prefer one eligible provider within the subscription lane before considering prepaid credits.
 * Readability/reserve are never bypassed and an all-ineligible set still throws its named error.
 */
export function selectWorkerProviderForPolicy(
  capacities: ProviderCapacity[],
  policy: EffectiveProviderRoutingPolicy,
  draw: number | RoutingDrawSeed = 0,
  timing?: ProviderHeadroomTiming,
): ProviderRoutingPolicySelection {
  const effective = capacities.filter((capacity) => policy.routableProviders.includes(capacity.provider));
  const automatic = () => selectWorkerProvider(effective, policy.reservePercent, draw, undefined, timing);
  if (policy.preference === "automatic") return { selection: automatic() };
  const preferred = effective.find((capacity) => capacity.provider === policy.preference);
  const subscriptionHeadroom = effective.some((capacity) => {
    const verdict = providerEligibility(capacity, policy.reservePercent, timing);
    return verdict.eligible && verdict.lane === undefined;
  });
  if (preferred && !(subscriptionHeadroom && providerEligibility(preferred, policy.reservePercent, timing).lane === "codex-credits")) {
    try {
      return { selection: selectWorkerProvider([preferred], policy.reservePercent, draw, undefined, timing) };
    } catch (error) {
      if (!(error instanceof ProviderCapacityBlockedError)) throw error;
    }
  }
  const selection = automatic();
  const reason = preferred ? providerEligibility(preferred, policy.reservePercent, timing).reason ?? "below-reserve" : "unreadable";
  return { selection, preferenceBypass: { provider: policy.preference, reason } };
}

/**
 * W1-T14200: the one clock and reset curve a routing decision judges every window with. The curve is
 * `root`'s plan/policy.yaml `headroom.curve`, the row the daemon loads for its dispatch gate; a policy that
 * cannot be loaded falls back to the same filesystem-free curve the daemon uses, and says so on stderr.
 */
export function providerHeadroomTiming(
  nowMs: number,
  root: string,
  loadCurve: () => HeadroomPolicy = () => headroomPolicyFromCurve(loadPolicy(policyPath(root)).values.headroom.curve),
): ProviderHeadroomTiming {
  try {
    return { nowMs, policy: loadCurve() };
  } catch (error) {
    console.error(JSON.stringify({ event: "worker.provider_headroom_policy_fallback", reason: String((error as Error)?.message ?? error).slice(0, 300) }));
    return { nowMs, policy: buildDefaultHeadroomPolicy() };
  }
}
