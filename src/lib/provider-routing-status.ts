/**
 * Durable, bounded projection of the provider-routing decision most recently made by the
 * daemon. The daemon and workers publish it; the console reads the projection. Capacity
 * probes and provider credentials therefore never cross into the console process.
 */
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import type { WorkerProviderId } from "./config.js";
import { WORKER_PROVIDER_IDS } from "./config-schema.js";
import type { ClaudeModelHealthRoute, ClaudeModelHealthSource, ClaudeModelHealthState } from "./claude-model-health.js";
import type {
  EffectiveProviderRoutingPolicy,
  ProviderPark,
  ProviderRoutingPolicyFallbackReason,
  ProviderRoutingPreference,
} from "./provider-routing-policy.js";
import { providerEligibility, type ProviderCapacity, type ProviderHeadroomTiming, type ProviderSelection } from "./worker-provider.js";

export const PROVIDER_ROUTING_STATUS_VERSION = 1;
/** BACKSTOP: field-count and string-length projection limits are the normal size controls. */
export const MAX_PROVIDER_ROUTING_SNAPSHOT_BYTES = 16 * 1024;
const MAX_WINDOWS_PER_PROVIDER = 8;
const MAX_CODEX_MODEL_OPTIONS = 32;
const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._()+:@-]{0,95}$/;
/** How old a lapsed provider-routing reading may be and still be judged: three of the daemon's own
 *  headroom sampling intervals (`3 * HEADROOM_SAMPLE_MAX_AGE_MS`, src/lib/daemon.ts), the bound the
 *  review widener pins as `REVIEW_PROVIDER_READING_MAX_AGE_MS`. A test pins the relationship.
 *  KIND: PRIMARY CONTROL — every {@link creditsLaneRoom} read consults it to decide whether a lapsed cache counts. */
export const PROVIDER_ROUTING_READING_MAX_AGE_MS = 900_000;

export type ProviderRoutingUnknownReason = "absent" | "unreadable" | "malformed" | "unsupported-version";
export type ProviderRoutingFreshness = "fresh" | "stale" | "not-probed" | "unknown";

export interface ProviderRoutingWindowStatus {
  name: string;
  usedPercent: number;
  resetsAt?: string;
}

export interface ProviderRoutingProviderStatus {
  provider: WorkerProviderId;
  readable: boolean;
  windows: ProviderRoutingWindowStatus[];
  allocationWindows?: ProviderRoutingWindowStatus[];
  reason?: "capacity-unreadable" | "authentication-unavailable" | "capacity-unavailable";
  accountLabel?: string;
  model?: string;
  effort?: string;
  modelDecision?: CodexModelDecisionStatus;
  /** Manual reset readiness. Count and earliest expiry ONLY — see {@link projectResetCredits}. */
  resetCredits?: ProviderRoutingResetCreditsStatus;
  /** W1-T13855: admitted past its reserve on prepaid Codex credits at the status's reserve. Never a balance:
   *  this file is served by `/v1/provider-routing`. */
  creditsLane?: true;
}

/**
 * What the operator is allowed to learn about manual resets: that some exist, and when the
 * soonest one lapses. Deliberately has NO id field. This status file is served verbatim by
 * `/v1/provider-routing` (`src/lib/serve.ts`), so every property here is PUBLISHED to any reader
 * holding the read scope; a reset-credit id is the argument to a spend, so it must not become
 * readable through a status endpoint.
 */
export interface ProviderRoutingResetCreditsStatus {
  availableCount: number;
  earliestExpiresAt?: number;
}

export interface CodexModelDecisionOptionStatus {
  id: string;
  displayName?: string;
  supportedEfforts: string[];
  accountDefault: boolean;
  mapped: boolean;
  eligible: boolean;
  selected: boolean;
  windows: ProviderRoutingWindowStatus[];
  reason?: "unmapped" | "unsupported-effort" | "quota-unreadable" | "below-reserve" | "divergence-incident";
}

export interface CodexModelDecisionStatus {
  requestedCapability: "economy" | "balanced" | "frontier";
  requestedEffort: string;
  mappedCandidates: string[];
  options: CodexModelDecisionOptionStatus[];
  selectedModel?: string;
  selectedEffort?: string;
  preferredModel?: string;
  preferenceBypass?: "unmapped" | "unsupported-effort" | "quota-unreadable" | "below-reserve" | "not-visible" | "divergence-incident";
}

export interface ProviderRoutingSelectedStatus {
  provider: WorkerProviderId;
  tightestRemainingPercent: number;
  allocationWeight?: number;
  allocationSharePercent?: number;
  accountLabel?: string;
  model?: string;
  effort?: string;
}

export interface ProviderRoutingModelHealthStatus {
  requestedModel?: string;
  routedModel?: string;
  state: ClaudeModelHealthState;
  source: ClaudeModelHealthSource;
  eligible: boolean;
}

export interface ProviderRoutingPolicyStatus {
  provenance: "default" | "overridden";
  committed: {
    enabledProviders: WorkerProviderId[];
    preference: "automatic";
    reservePercent: number;
    parks: [];
    codexModelPreference: null;
  };
  enabledProviders: WorkerProviderId[];
  routableProviders: WorkerProviderId[];
  preference: ProviderRoutingPreference;
  reservePercent: number;
  parks: ProviderPark[];
  codexModelPreference?: { capability: "economy" | "balanced" | "frontier"; effort: string; model: string };
  overrideExpiresAt?: string;
  writtenAt?: string;
  writerFingerprint?: string;
  fallback?: { reason: ProviderRoutingPolicyFallbackReason };
}

export interface ProviderRoutingPreferenceBypass {
  provider: WorkerProviderId;
  reason: "unreadable" | "below-reserve" | "refused-until-reset" | "excluded";
}

export interface ProviderRoutingStatus {
  version: number;
  state: "unknown" | "not-probed" | "selected" | "blocked";
  freshness: ProviderRoutingFreshness;
  reason?: ProviderRoutingUnknownReason;
  enabledProviders?: WorkerProviderId[];
  reservePercent?: number;
  observedAt?: string;
  freshUntil?: string;
  /** W1-T18618: when `modelHealth` and the stored `policy` were observed: the refresh file's time when they come from it. */
  policyObservedAt?: string;
  providers?: ProviderRoutingProviderStatus[];
  selected?: ProviderRoutingSelectedStatus;
  blockedReason?: "no-provider-headroom";
  modelHealth?: ProviderRoutingModelHealthStatus;
  policy?: ProviderRoutingPolicyStatus;
  preferenceBypass?: ProviderRoutingPreferenceBypass;
}

interface ProviderRoutingWriteBase {
  enabledProviders: readonly WorkerProviderId[];
  reservePercent: number;
  observedAtMs: number;
  cacheValidMs: number;
  policy?: EffectiveProviderRoutingPolicy;
  modelHealth?: ClaudeModelHealthRoute;
  preferenceBypass?: ProviderRoutingPreferenceBypass;
  /** W1-T14200: the routing decision's clock and reset curve; absent, the projection keeps the flat reserve. */
  headroomTiming?: ProviderHeadroomTiming;
}

export type ProviderRoutingWriteInput = ProviderRoutingWriteBase &
  (
    | { state: "not-probed" }
    | { state: "selected"; capacities: readonly ProviderCapacity[]; selection: ProviderSelection }
    | { state: "blocked"; capacities: readonly ProviderCapacity[] }
    | { state: "invalidate-credits" }
  );

export function providerRoutingStatusPath(root: string): string {
  return join(root, "state", "provider-routing-status.json");
}

/** A `not-probed` write publishes only the policy and model health here, apart from the probed
 *  reading in {@link providerRoutingStatusPath}, so a policy refresh cannot overwrite a selection. */
export function policyRefreshPath(root: string): string {
  return join(root, "state", "provider-routing-policy-status.json");
}

function safeLabel(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_LABEL.test(value) ? value : undefined;
}

function providerId(value: unknown): WorkerProviderId | undefined {
  return value === "claude" || value === "codex" ? value : undefined;
}

/** W1-T4562: a POLICY names any configured worker provider -- the committed host policy enables
 *  `cash` today, and `openweight` is a valid id -- while capacity rows are still only ever the two
 *  subscription providers ({@link providerId}). Reading a policy through the capacity check made
 *  every projection with `cash` enabled read `malformed`, blanking GET /v1/provider-routing and
 *  refusing every policy write as `provider_policy_unavailable`. */
function policyProviderId(value: unknown): WorkerProviderId | undefined {
  return typeof value === "string" && (WORKER_PROVIDER_IDS as readonly string[]).includes(value) ? (value as WorkerProviderId) : undefined;
}

function safePercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function safeAllocationWeight(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10_000 ? value : undefined;
}

function isoTime(value: unknown): string | undefined {
  let millis: number;
  if (typeof value === "number" && Number.isFinite(value)) {
    millis = Math.abs(value) < 1_000_000_000_000 ? value * 1000 : value;
  } else if (typeof value === "string") {
    millis = Date.parse(value);
  } else {
    return undefined;
  }
  if (!Number.isFinite(millis)) return undefined;
  try {
    return new Date(millis).toISOString();
  } catch {
    // Invalid or out-of-range timestamps are omitted, never rewritten as the current time.
    return undefined;
  }
}

function closedUnreadableReason(detail: unknown): ProviderRoutingProviderStatus["reason"] {
  if (typeof detail !== "string") return "capacity-unreadable";
  if (/auth|credential|login|token/i.test(detail)) return "authentication-unavailable";
  if (/unavailable|request|exit|timeout|network|connect/i.test(detail)) return "capacity-unavailable";
  return "capacity-unreadable";
}

function projectModelDecision(capacity: ProviderCapacity): CodexModelDecisionStatus | undefined {
  const decision = capacity.modelDecision;
  if (!decision) return undefined;
  if (
    decision.requestedCapability !== "economy" &&
    decision.requestedCapability !== "balanced" &&
    decision.requestedCapability !== "frontier"
  ) return undefined;
  const requestedEffort = safeLabel(decision.requestedEffort);
  if (!requestedEffort) return undefined;
  const mappedCandidates = decision.mappedCandidates.slice(0, MAX_CODEX_MODEL_OPTIONS)
    .map(safeLabel).filter((value): value is string => value !== undefined);
  const options: CodexModelDecisionOptionStatus[] = [];
  for (const option of decision.options.slice(0, MAX_CODEX_MODEL_OPTIONS)) {
    const id = safeLabel(option.id);
    if (!id) continue;
    const supportedEfforts = option.supportedEfforts.slice(0, 8)
      .map(safeLabel).filter((value): value is string => value !== undefined);
    const windows: ProviderRoutingWindowStatus[] = [];
    for (const window of option.windows.slice(0, MAX_WINDOWS_PER_PROVIDER)) {
      const name = safeLabel(window.name);
      const usedPercent = safePercent(window.usedPercent);
      if (!name || usedPercent === undefined) continue;
      const resetsAt = isoTime(window.resetsAt);
      windows.push({ name, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
    }
    options.push({
      id,
      ...(safeLabel(option.displayName) ? { displayName: safeLabel(option.displayName) } : {}),
      supportedEfforts,
      accountDefault: option.accountDefault === true,
      mapped: option.mapped === true,
      eligible: option.eligible === true,
      selected: option.selected === true,
      windows,
      ...(option.reason ? { reason: option.reason } : {}),
    });
  }
  return {
    requestedCapability: decision.requestedCapability,
    requestedEffort,
    mappedCandidates,
    options,
    ...(safeLabel(decision.selectedModel) ? { selectedModel: safeLabel(decision.selectedModel) } : {}),
    ...(safeLabel(decision.selectedEffort) ? { selectedEffort: safeLabel(decision.selectedEffort) } : {}),
    ...(safeLabel(decision.preferredModel) ? { preferredModel: safeLabel(decision.preferredModel) } : {}),
    ...(decision.preferenceBypass ? { preferenceBypass: decision.preferenceBypass } : {}),
  };
}

function projectWindows(candidates: ReadonlyArray<ProviderCapacity["windows"][number]>): ProviderRoutingWindowStatus[] {
  const windows: ProviderRoutingWindowStatus[] = [];
  for (const candidate of candidates.slice(0, MAX_WINDOWS_PER_PROVIDER)) {
    const name = safeLabel(candidate.name);
    const usedPercent = safePercent(candidate.usedPercent);
    if (!name || usedPercent === undefined) continue;
    const resetsAt = isoTime(candidate.resetsAt);
    windows.push({ name, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
  }
  return windows;
}

/**
 * Rebuild the readiness block FIELD BY FIELD. Never spread the parsed object: a spread would
 * publish whatever the upstream shape gains next, and the field that grows here is the one that
 * carries credit ids. Both numbers are re-validated because this projection is also the boundary
 * a hand-built capacity crosses in tests and callers.
 */
function projectResetCredits(capacity: ProviderCapacity): ProviderRoutingResetCreditsStatus | undefined {
  const credits = capacity.resetCredits;
  if (!credits || typeof credits !== "object") return undefined;
  const count = credits.availableCount;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return undefined;
  const expiresAt = credits.earliestExpiresAt;
  const usable = typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0;
  return usable ? { availableCount: count, earliestExpiresAt: expiresAt } : { availableCount: count };
}

function projectCapacity(capacity: ProviderCapacity, reservePercent: number,
  timing?: ProviderHeadroomTiming): ProviderRoutingProviderStatus | undefined {
  const provider = providerId(capacity.provider);
  if (!provider) return undefined;
  // W1-T14200: judged with the auction's own clock and reset curve, so the published lane is the one it drew.
  const creditsLane = providerEligibility(capacity, reservePercent, timing).lane === "codex-credits";
  const windows = projectWindows(capacity.windows);
  const allocationWindows = capacity.allocationWindows ? projectWindows(capacity.allocationWindows) : undefined;
  const modelDecision = projectModelDecision(capacity);
  const resetCredits = projectResetCredits(capacity);
  return {
    provider,
    readable: capacity.readable === true,
    windows,
    ...(allocationWindows ? { allocationWindows } : {}),
    ...(capacity.readable ? {} : { reason: closedUnreadableReason(capacity.detail) }),
    ...(safeLabel(capacity.accountLabel) ? { accountLabel: safeLabel(capacity.accountLabel) } : {}),
    ...(safeLabel(capacity.model) ? { model: safeLabel(capacity.model) } : {}),
    ...(safeLabel(capacity.effort) ? { effort: safeLabel(capacity.effort) } : {}),
    ...(modelDecision ? { modelDecision } : {}),
    ...(resetCredits ? { resetCredits } : {}),
    ...(creditsLane ? { creditsLane: true as const } : {}),
  };
}

function projectCapacities(capacities: readonly ProviderCapacity[], reservePercent: number,
  timing?: ProviderHeadroomTiming): ProviderRoutingProviderStatus[] {
  const seen = new Set<WorkerProviderId>();
  const projected: ProviderRoutingProviderStatus[] = [];
  for (const capacity of capacities) {
    const row = projectCapacity(capacity, reservePercent, timing);
    if (!row || seen.has(row.provider)) continue;
    seen.add(row.provider);
    projected.push(row);
    if (seen.size === 2) break;
  }
  return projected;
}

function projectPolicy(policy: EffectiveProviderRoutingPolicy): ProviderRoutingPolicyStatus {
  return {
    provenance: policy.provenance,
    committed: {
      enabledProviders: [...policy.committed.enabledProviders],
      preference: "automatic",
      reservePercent: policy.committed.reservePercent,
      parks: [],
      codexModelPreference: null,
    },
    enabledProviders: [...policy.enabledProviders],
    routableProviders: [...policy.routableProviders],
    preference: policy.preference,
    reservePercent: policy.reservePercent,
    parks: policy.parks.map((park) => ({ ...park })),
    ...(policy.codexModelPreference ? { codexModelPreference: { ...policy.codexModelPreference } } : {}),
    ...(policy.overrideExpiresAt ? { overrideExpiresAt: policy.overrideExpiresAt } : {}),
    ...(policy.writtenAt ? { writtenAt: policy.writtenAt } : {}),
    ...(policy.writerFingerprint ? { writerFingerprint: policy.writerFingerprint } : {}),
    ...(policy.fallback ? { fallback: { ...policy.fallback } } : {}),
  };
}

function projectModelHealth(value: unknown): ProviderRoutingModelHealthStatus | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const state = raw.state;
  const source = raw.source;
  if (
    (state !== "healthy" && state !== "degraded" && state !== "unknown") ||
    (source !== "fresh" && source !== "stale" && source !== "unknown") ||
    typeof raw.eligible !== "boolean"
  ) return undefined;
  const requestedModel = raw.requestedModel === undefined ? undefined : safeLabel(raw.requestedModel);
  const routedModel = raw.routedModel === undefined ? undefined : safeLabel(raw.routedModel);
  if (raw.requestedModel !== undefined && !requestedModel) return undefined;
  if (raw.routedModel !== undefined && !routedModel) return undefined;
  return {
    ...(requestedModel ? { requestedModel } : {}),
    ...(routedModel ? { routedModel } : {}),
    state,
    source,
    eligible: raw.eligible,
  };
}

function projectWrite(input: Exclude<ProviderRoutingWriteInput, { state: "invalidate-credits" }>): ProviderRoutingStatus {
  if (!Number.isFinite(input.observedAtMs)) throw new Error("provider routing observation time is invalid");
  if (!Number.isFinite(input.cacheValidMs) || input.cacheValidMs <= 0) {
    throw new Error("provider routing freshness bound is invalid");
  }
  const observedAtMs = input.observedAtMs;
  const cacheValidMs = input.cacheValidMs;
  const enabledProviders = [...new Set(input.enabledProviders.map(providerId).filter((p): p is WorkerProviderId => p !== undefined))];
  const reservePercent = safePercent(input.reservePercent);
  if (reservePercent === undefined || reservePercent >= 100) throw new Error("provider routing reserve is invalid");
  const modelHealth = input.modelHealth ? projectModelHealth(input.modelHealth) : undefined;
  if (input.modelHealth && !modelHealth) throw new Error("provider routing model-health observation is invalid");
  const base = {
    version: PROVIDER_ROUTING_STATUS_VERSION,
    enabledProviders,
    reservePercent,
    observedAt: new Date(observedAtMs).toISOString(),
    freshUntil: new Date(observedAtMs + cacheValidMs).toISOString(),
    ...(modelHealth ? { modelHealth } : {}),
    ...(input.policy ? { policy: projectPolicy(input.policy) } : {}),
    ...(input.preferenceBypass ? { preferenceBypass: { ...input.preferenceBypass } } : {}),
  };
  if (input.state === "not-probed") {
    return { ...base, state: "not-probed", freshness: "not-probed", providers: [] };
  }
  const providers = projectCapacities(input.capacities, reservePercent, input.headroomTiming);
  if (input.state === "blocked") {
    return { ...base, state: "blocked", freshness: "fresh", providers, blockedReason: "no-provider-headroom" };
  }
  const selectedCapacity = projectCapacity(input.selection.capacity, reservePercent, input.headroomTiming);
  const tightestRemainingPercent = safePercent(input.selection.tightestRemainingPercent);
  if (tightestRemainingPercent === undefined) throw new Error("provider routing selection headroom is invalid");
  const hasAllocation = input.selection.allocationWeight !== undefined || input.selection.allocationSharePercent !== undefined;
  const allocationWeight = safeAllocationWeight(input.selection.allocationWeight);
  const allocationSharePercent = safePercent(input.selection.allocationSharePercent);
  if (hasAllocation && (allocationWeight === undefined || allocationSharePercent === undefined)) {
    throw new Error("provider routing selection allocation is invalid");
  }
  return {
    ...base,
    state: "selected",
    freshness: "fresh",
    providers,
    selected: {
      provider: input.selection.provider,
      tightestRemainingPercent,
      ...(allocationWeight !== undefined ? { allocationWeight, allocationSharePercent } : {}),
      ...(selectedCapacity?.accountLabel ? { accountLabel: selectedCapacity.accountLabel } : {}),
      ...(selectedCapacity?.model ? { model: selectedCapacity.model } : {}),
      ...(selectedCapacity?.effort ? { effort: selectedCapacity.effort } : {}),
    },
  };
}

/**
 * W1-T13855: the credits-invalidation cutoff lives BESIDE the snapshot, as the NAME of an empty file, so
 * recording it needs no read-modify-write of the snapshot and no lock. A cash fallback that ran out of
 * credits records the instant it observed; the READER then drops the codex credits-lane flag from any
 * snapshot observed at or before it. A funded publish racing the fallback therefore cannot resurrect
 * the flag whichever rename lands last, and no publish is ever refused or dropped on the cutoff's account.
 * Several processes may record at once: each writes its own uniquely named file and prunes only the
 * strictly older ones, so the largest cutoff always survives.
 */
const CREDITS_CUTOFF_PREFIX = "provider-routing-credits-cutoff-";

function creditsCutoffEntries(dir: string): Array<{ name: string; ms: number }> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // An absent or unreadable state directory carries no cutoff: the reading is then trusted as written.
    return [];
  }
  const entries: Array<{ name: string; ms: number }> = [];
  for (const name of names) {
    if (!name.startsWith(CREDITS_CUTOFF_PREFIX)) continue;
    const ms = Number(name.slice(CREDITS_CUTOFF_PREFIX.length));
    if (Number.isSafeInteger(ms)) entries.push({ name, ms });
  }
  return entries;
}

function creditsCutoffMs(root: string): number {
  return creditsCutoffEntries(dirname(providerRoutingStatusPath(root))).reduce((max, entry) => Math.max(max, entry.ms), Number.NEGATIVE_INFINITY);
}

function recordCreditsInvalidation(root: string, observedAtMs: number): void {
  if (!Number.isFinite(observedAtMs)) throw new Error("provider routing observation time is invalid");
  const dir = dirname(providerRoutingStatusPath(root));
  const ms = Math.trunc(observedAtMs);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (creditsCutoffEntries(dir).some((entry) => entry.ms >= ms)) return; // an equal or newer cutoff already covers it
  writeFileSync(join(dir, `${CREDITS_CUTOFF_PREFIX}${ms}`), "", { mode: 0o600 });
  for (const entry of creditsCutoffEntries(dir)) {
    if (entry.ms >= ms) continue;
    try {
      unlinkSync(join(dir, entry.name));
    } catch {
      // Another process already pruned it; a leftover older cutoff never lowers the maximum.
    }
  }
}

let temporarySequence = 0;

/** Atomically publish quota observations and policy refreshes to separate mode-0600 files.
 *  W1-T4445: a pinned Claude spawn refreshes policy and model health independently of quota.
 *  The last completed quota rename remains visible while a policy refresh publishes. */
export function writeProviderRoutingStatus(root: string, input: ProviderRoutingWriteInput): void {
  if (input.state === "invalidate-credits") {
    recordCreditsInvalidation(root, input.observedAtMs);
    return;
  }
  const target = input.state === "not-probed" ? policyRefreshPath(root) : providerRoutingStatusPath(root);
  const payload = `${JSON.stringify(projectWrite(input))}\n`;
  if (Buffer.byteLength(payload) > MAX_PROVIDER_ROUTING_SNAPSHOT_BYTES) {
    throw new Error("provider routing snapshot exceeds its fixed size bound");
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  temporarySequence += 1;
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}-${temporarySequence}`;
  try {
    writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, target);
    chmodSync(target, 0o600);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Best-effort cleanup; preserve the original write failure.
    }
    throw error;
  }
}

function unknown(reason: ProviderRoutingUnknownReason): ProviderRoutingStatus {
  return { version: PROVIDER_ROUTING_STATUS_VERSION, state: "unknown", freshness: "unknown", reason };
}

function parseProviderList(value: unknown, allowEmpty = false): WorkerProviderId[] | undefined {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) return undefined;
  const providers = value.map(policyProviderId).filter((provider): provider is WorkerProviderId => provider !== undefined);
  if (providers.length !== value.length || new Set(providers).size !== providers.length) return undefined;
  return providers;
}

function parseWindows(value: unknown): ProviderRoutingWindowStatus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const windows: ProviderRoutingWindowStatus[] = [];
  for (const candidate of value.slice(0, MAX_WINDOWS_PER_PROVIDER)) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const window = candidate as Record<string, unknown>;
    const name = safeLabel(window.name);
    const usedPercent = safePercent(window.usedPercent);
    if (!name || usedPercent === undefined) return undefined;
    const resetsAt = isoTime(window.resetsAt);
    windows.push({ name, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
  }
  return windows;
}

function parseCodexPreference(value: unknown): ProviderRoutingPolicyStatus["codexModelPreference"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const capability = raw.capability;
  const effort = safeLabel(raw.effort);
  const model = safeLabel(raw.model);
  if (
    (capability !== "economy" && capability !== "balanced" && capability !== "frontier") ||
    !effort ||
    !model
  ) return undefined;
  return { capability, effort, model };
}

function parseModelDecision(value: unknown): CodexModelDecisionStatus | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const requestedCapability = raw.requestedCapability;
  const requestedEffort = safeLabel(raw.requestedEffort);
  if (
    (requestedCapability !== "economy" && requestedCapability !== "balanced" && requestedCapability !== "frontier") ||
    !requestedEffort ||
    !Array.isArray(raw.mappedCandidates) ||
    !Array.isArray(raw.options)
  ) return undefined;
  const mappedCandidates = raw.mappedCandidates.slice(0, MAX_CODEX_MODEL_OPTIONS)
    .map(safeLabel).filter((candidate): candidate is string => candidate !== undefined);
  if (mappedCandidates.length !== Math.min(raw.mappedCandidates.length, MAX_CODEX_MODEL_OPTIONS)) return undefined;
  const options: CodexModelDecisionOptionStatus[] = [];
  for (const candidate of raw.options.slice(0, MAX_CODEX_MODEL_OPTIONS)) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const option = candidate as Record<string, unknown>;
    const id = safeLabel(option.id);
    if (
      !id ||
      !Array.isArray(option.supportedEfforts) ||
      typeof option.accountDefault !== "boolean" ||
      typeof option.mapped !== "boolean" ||
      typeof option.eligible !== "boolean" ||
      typeof option.selected !== "boolean" ||
      !Array.isArray(option.windows)
    ) return undefined;
    const supportedEfforts = option.supportedEfforts.slice(0, 8)
      .map(safeLabel).filter((effort): effort is string => effort !== undefined);
    if (supportedEfforts.length !== Math.min(option.supportedEfforts.length, 8)) return undefined;
    const windows: ProviderRoutingWindowStatus[] = [];
    for (const rawWindow of option.windows.slice(0, MAX_WINDOWS_PER_PROVIDER)) {
      if (!rawWindow || typeof rawWindow !== "object" || Array.isArray(rawWindow)) return undefined;
      const window = rawWindow as Record<string, unknown>;
      const name = safeLabel(window.name);
      const usedPercent = safePercent(window.usedPercent);
      const resetsAt = window.resetsAt === undefined ? undefined : isoTime(window.resetsAt);
      if (!name || usedPercent === undefined || (window.resetsAt !== undefined && !resetsAt)) return undefined;
      windows.push({ name, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
    }
    const reason = option.reason;
    if (
      reason !== undefined &&
      reason !== "unmapped" &&
      reason !== "unsupported-effort" &&
      reason !== "quota-unreadable" &&
      reason !== "below-reserve" &&
      reason !== "divergence-incident"
    ) return undefined;
    options.push({
      id,
      ...(safeLabel(option.displayName) ? { displayName: safeLabel(option.displayName) } : {}),
      supportedEfforts,
      accountDefault: option.accountDefault,
      mapped: option.mapped,
      eligible: option.eligible,
      selected: option.selected,
      windows,
      ...(reason ? { reason } : {}),
    });
  }
  const preferenceBypass = raw.preferenceBypass;
  if (
    preferenceBypass !== undefined &&
    preferenceBypass !== "unmapped" &&
    preferenceBypass !== "unsupported-effort" &&
    preferenceBypass !== "quota-unreadable" &&
    preferenceBypass !== "below-reserve" &&
    preferenceBypass !== "not-visible" &&
    preferenceBypass !== "divergence-incident"
  ) return undefined;
  return {
    requestedCapability,
    requestedEffort,
    mappedCandidates,
    options,
    ...(safeLabel(raw.selectedModel) ? { selectedModel: safeLabel(raw.selectedModel) } : {}),
    ...(safeLabel(raw.selectedEffort) ? { selectedEffort: safeLabel(raw.selectedEffort) } : {}),
    ...(safeLabel(raw.preferredModel) ? { preferredModel: safeLabel(raw.preferredModel) } : {}),
    ...(preferenceBypass ? { preferenceBypass } : {}),
  };
}

function parsePolicy(value: unknown): ProviderRoutingPolicyStatus | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.provenance !== "default" && raw.provenance !== "overridden") return undefined;
  if (!raw.committed || typeof raw.committed !== "object" || Array.isArray(raw.committed)) return undefined;
  const committedRaw = raw.committed as Record<string, unknown>;
  const committedProviders = parseProviderList(committedRaw.enabledProviders);
  const committedReserve = safePercent(committedRaw.reservePercent);
  if (
    !committedProviders ||
    committedRaw.preference !== "automatic" ||
    !Array.isArray(committedRaw.parks) ||
    committedRaw.parks.length !== 0 ||
    committedReserve === undefined ||
    committedReserve >= 100 ||
    (committedRaw.codexModelPreference !== undefined && committedRaw.codexModelPreference !== null)
  ) return undefined;
  const enabledProviders = parseProviderList(raw.enabledProviders);
  const routableProviders = parseProviderList(raw.routableProviders);
  const preference: ProviderRoutingPreference | undefined =
    raw.preference === "automatic" ? "automatic" : policyProviderId(raw.preference);
  const reservePercent = safePercent(raw.reservePercent);
  if (
    !enabledProviders ||
    !routableProviders ||
    preference === undefined ||
    reservePercent === undefined ||
    reservePercent >= 100 ||
    !Array.isArray(raw.parks)
  ) return undefined;
  const parks: ProviderPark[] = [];
  for (const candidate of raw.parks.slice(0, 2)) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const park = candidate as Record<string, unknown>;
    const provider = policyProviderId(park.provider);
    const until = isoTime(park.until);
    if (!provider || !until) return undefined;
    parks.push({ provider, until });
  }
  const overrideExpiresAt = raw.overrideExpiresAt === undefined ? undefined : isoTime(raw.overrideExpiresAt);
  const writtenAt = raw.writtenAt === undefined ? undefined : isoTime(raw.writtenAt);
  const writerFingerprint =
    typeof raw.writerFingerprint === "string" &&
    (raw.writerFingerprint === "unknown" || /^[a-f0-9]{12}$/.test(raw.writerFingerprint))
      ? raw.writerFingerprint
      : undefined;
  if (raw.overrideExpiresAt !== undefined && !overrideExpiresAt) return undefined;
  if (raw.writtenAt !== undefined && !writtenAt) return undefined;
  if (raw.writerFingerprint !== undefined && !writerFingerprint) return undefined;
  const fallbackRaw = raw.fallback;
  let fallback: ProviderRoutingPolicyStatus["fallback"];
  if (fallbackRaw !== undefined) {
    if (!fallbackRaw || typeof fallbackRaw !== "object" || Array.isArray(fallbackRaw)) return undefined;
    const reason = (fallbackRaw as Record<string, unknown>).reason;
    if (
      reason !== "unreadable" &&
      reason !== "malformed" &&
      reason !== "unsupported-version" &&
      reason !== "expired" &&
      reason !== "incompatible-with-config"
    ) return undefined;
    fallback = { reason };
  }
  const codexModelPreference = raw.codexModelPreference === undefined
    ? undefined
    : parseCodexPreference(raw.codexModelPreference);
  if (raw.codexModelPreference !== undefined && !codexModelPreference) return undefined;
  return {
    provenance: raw.provenance,
    committed: {
      enabledProviders: committedProviders,
      preference: "automatic",
      reservePercent: committedReserve,
      parks: [],
      codexModelPreference: null,
    },
    enabledProviders,
    routableProviders,
    preference,
    reservePercent,
    parks,
    ...(codexModelPreference ? { codexModelPreference } : {}),
    ...(overrideExpiresAt ? { overrideExpiresAt } : {}),
    ...(writtenAt ? { writtenAt } : {}),
    ...(writerFingerprint ? { writerFingerprint } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

function parseSnapshot(value: unknown, nowMs: number): ProviderRoutingStatus | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.version !== PROVIDER_ROUTING_STATUS_VERSION) return undefined;
  if (raw.state !== "not-probed" && raw.state !== "selected" && raw.state !== "blocked") return undefined;
  const reservePercent = safePercent(raw.reservePercent);
  if (!Array.isArray(raw.enabledProviders) || reservePercent === undefined || reservePercent >= 100) return undefined;
  const observedAt = isoTime(raw.observedAt);
  const freshUntil = isoTime(raw.freshUntil);
  if (!observedAt || !freshUntil) return undefined;
  const enabledProviders = raw.enabledProviders.map(providerId).filter((p): p is WorkerProviderId => p !== undefined);
  if (enabledProviders.length !== raw.enabledProviders.length) return undefined;
  const rawProviders = Array.isArray(raw.providers) ? raw.providers : [];
  const providers: ProviderRoutingProviderStatus[] = [];
  for (const item of rawProviders.slice(0, 2)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const row = item as Record<string, unknown>;
    const provider = providerId(row.provider);
    if (!provider || typeof row.readable !== "boolean" || !Array.isArray(row.windows)) return undefined;
    const windows = parseWindows(row.windows);
    if (!windows) return undefined;
    const allocationWindows = row.allocationWindows === undefined ? undefined : parseWindows(row.allocationWindows);
    if (row.allocationWindows !== undefined && !allocationWindows) return undefined;
    const modelDecision = row.modelDecision === undefined ? undefined : parseModelDecision(row.modelDecision);
    if (row.modelDecision !== undefined && !modelDecision) return undefined;
    providers.push({
      provider,
      readable: row.readable,
      windows,
      ...(allocationWindows ? { allocationWindows } : {}),
      ...(row.reason === "capacity-unreadable" || row.reason === "authentication-unavailable" || row.reason === "capacity-unavailable"
        ? { reason: row.reason }
        : {}),
      ...(safeLabel(row.accountLabel) ? { accountLabel: safeLabel(row.accountLabel) } : {}),
      ...(safeLabel(row.model) ? { model: safeLabel(row.model) } : {}),
      ...(safeLabel(row.effort) ? { effort: safeLabel(row.effort) } : {}),
      ...(modelDecision ? { modelDecision } : {}),
      ...(row.creditsLane === true ? { creditsLane: true as const } : {}),
    });
  }
  const freshness: ProviderRoutingFreshness =
    raw.state === "not-probed" ? "not-probed" : nowMs <= Date.parse(freshUntil) ? "fresh" : "stale";
  const base: ProviderRoutingStatus = {
    version: PROVIDER_ROUTING_STATUS_VERSION,
    state: raw.state,
    freshness,
    enabledProviders,
    reservePercent,
    observedAt,
    freshUntil,
    providers,
  };
  if (raw.modelHealth !== undefined) {
    const modelHealth = projectModelHealth(raw.modelHealth);
    if (!modelHealth) return undefined;
    base.modelHealth = modelHealth;
  }
  if (raw.policy !== undefined) {
    const policy = parsePolicy(raw.policy);
    if (!policy) return undefined;
    base.policy = policy;
  }
  if (raw.preferenceBypass !== undefined) {
    if (!raw.preferenceBypass || typeof raw.preferenceBypass !== "object" || Array.isArray(raw.preferenceBypass)) return undefined;
    const bypass = raw.preferenceBypass as Record<string, unknown>;
    const provider = providerId(bypass.provider);
    if (!provider || (bypass.reason !== "unreadable" && bypass.reason !== "below-reserve" && bypass.reason !== "refused-until-reset" && bypass.reason !== "excluded")) return undefined;
    base.preferenceBypass = { provider, reason: bypass.reason };
  }
  if (raw.state === "blocked") {
    if (raw.blockedReason !== "no-provider-headroom") return undefined;
    return { ...base, blockedReason: "no-provider-headroom" };
  }
  if (raw.state === "selected") {
    if (!raw.selected || typeof raw.selected !== "object" || Array.isArray(raw.selected)) return undefined;
    const selectedRaw = raw.selected as Record<string, unknown>;
    const provider = providerId(selectedRaw.provider);
    const tightestRemainingPercent = safePercent(selectedRaw.tightestRemainingPercent);
    if (!provider || tightestRemainingPercent === undefined) return undefined;
    const hasAllocation = selectedRaw.allocationWeight !== undefined || selectedRaw.allocationSharePercent !== undefined;
    const allocationWeight = safeAllocationWeight(selectedRaw.allocationWeight);
    const allocationSharePercent = safePercent(selectedRaw.allocationSharePercent);
    if (hasAllocation && (allocationWeight === undefined || allocationSharePercent === undefined)) return undefined;
    return {
      ...base,
      selected: {
        provider,
        tightestRemainingPercent,
        ...(allocationWeight !== undefined ? { allocationWeight, allocationSharePercent } : {}),
        ...(safeLabel(selectedRaw.accountLabel) ? { accountLabel: safeLabel(selectedRaw.accountLabel) } : {}),
        ...(safeLabel(selectedRaw.model) ? { model: safeLabel(selectedRaw.model) } : {}),
        ...(safeLabel(selectedRaw.effort) ? { effort: safeLabel(selectedRaw.effort) } : {}),
      },
    };
  }
  return base;
}

/** Read-only projection. Absence/corruption/permission failure is explicit and never fabricated as zero. */
export function readProviderRoutingStatus(
  root: string,
  deps: { now?: () => number; readFile?: (path: string, encoding: BufferEncoding) => string } = {},
): ProviderRoutingStatus {
  const readFile = deps.readFile ?? readFileSync;
  const nowMs = (deps.now ?? Date.now)();
  const status = readSnapshot(providerRoutingStatusPath(root), nowMs, readFile);
  const refresh = readSnapshot(policyRefreshPath(root), nowMs, readFile);
  // W1-T18618: `observedAt` stays the status file's, so the parts a refresh replaces carry the time of the file they came from.
  for (const reading of [status, refresh]) {
    if (reading.observedAt !== undefined && (reading.policy || reading.modelHealth)) reading.policyObservedAt = reading.observedAt;
  }
  if (refresh.state === "not-probed" && (status.state === "unknown" || status.state === "not-probed")) return refresh;
  // A refresh file that exists but cannot be trusted is refused as what it is (malformed, unreadable,
  // unsupported-version); it is never hidden behind the probed file's mere absence.
  if (status.state === "unknown" && status.reason === "absent" &&
      refresh.state === "unknown" && refresh.reason !== "absent") return refresh;
  if (refresh.state === "not-probed" && refresh.observedAt !== undefined &&
      status.observedAt !== undefined && Date.parse(refresh.observedAt) >= Date.parse(status.observedAt)) {
    if (refresh.policy) status.policy = refresh.policy;
    if (refresh.modelHealth) status.modelHealth = refresh.modelHealth;
    if (refresh.policyObservedAt) status.policyObservedAt = refresh.policyObservedAt;
  }
  if (status.providers?.some((row) => row.creditsLane) && status.observedAt !== undefined &&
      Date.parse(status.observedAt) <= creditsCutoffMs(root)) {
    // A reading observed at or before a recorded invalidation no longer vouches for credits.
    return { ...status, providers: status.providers.map(({ creditsLane: _lane, ...row }) => row) };
  }
  return status;
}

function readSnapshot(
  path: string,
  nowMs: number,
  readFile: (path: string, encoding: BufferEncoding) => string,
): ProviderRoutingStatus {
  let raw: string;
  try {
    raw = readFile(path, "utf8");
  } catch (error) {
    // ENOENT is absence; every other read failure is explicitly unreadable.
    return unknown((error as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : "unreadable");
  }
  if (Buffer.byteLength(raw) > MAX_PROVIDER_ROUTING_SNAPSHOT_BYTES) return unknown("malformed");
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.version !== PROVIDER_ROUTING_STATUS_VERSION) return unknown("unsupported-version");
    return parseSnapshot(parsed, nowMs) ?? unknown("malformed");
  } catch {
    // JSON and schema failures are distinct from absent and unreadable state.
    return unknown("malformed");
  }
}

/**
 * W1-T13855: whether the routing status shows a squeeze the Codex credits lane is carrying — the one
 * case the review widener may treat as provider room. It holds only for
 * a selected reading the router still vouches for, or a lapsed one within
 * {@link PROVIDER_ROUTING_READING_MAX_AGE_MS}, whose codex row is on the credits lane while no
 * provider row has subscription headroom at the status's reserve. A blocked, unknown, not-probed or
 * older status never counts: an old reading must not quietly authorise anything.
 */
export function creditsLaneRoom(status: ProviderRoutingStatus, nowMs: number): boolean {
  if (status.state !== "selected" || status.reservePercent === undefined) return false;
  const observedMs = status.observedAt ? Date.parse(status.observedAt) : Number.NaN;
  const ageMs = Number.isFinite(observedMs) ? Math.max(0, nowMs - observedMs) : Number.POSITIVE_INFINITY;
  if (status.freshness !== "fresh" && !(status.freshness === "stale" && ageMs <= PROVIDER_ROUTING_READING_MAX_AGE_MS)) return false;
  // A policy-only write can leave windows from disabled providers in the retained reading.
  const routable = status.policy?.routableProviders ?? status.enabledProviders;
  if (routable === undefined || !routable.includes("codex")) return false;
  const providers = status.providers ?? [];
  const ceiling = 100 - status.reservePercent;
  const subscriptionHeadroom = providers.some((row) => routable.includes(row.provider) &&
    row.readable && row.creditsLane !== true && row.windows.length > 0 &&
    row.windows.every((window) => window.usedPercent < ceiling));
  return !subscriptionHeadroom && providers.some((row) => row.provider === "codex" && row.creditsLane === true);
}

/** W1-T15495: how long an enabled provider's capacity may read unreadable, observation to observation, before the daemon pages. */
export const PROVIDER_UNREADABLE_PAGE_MS = 60 * 60 * 1000;
/** The watch looks at the status file at most this often: the daemon's freshness read that carries it runs every few seconds. */
export const PROVIDER_READABILITY_WATCH_INTERVAL_MS = 60_000;
export const PROVIDER_READABLE_RESTORED_STEP = "provider.readable_restored";

export type ProviderUnreadableReason = NonNullable<ProviderRoutingProviderStatus["reason"]>;

/** One provider's open unreadable stretch. `paged` is set only once an escalation was actually raised. */
export interface ProviderOutage {
  firstUnreadableAt: string;
  reason: ProviderUnreadableReason;
  paged: boolean;
  /** W1-T17652: the page's issue URL, kept so the stretch's end can close it. */
  issueUrl?: string;
}
export type ProviderOutages = Partial<Record<WorkerProviderId, ProviderOutage>>;

export interface ProviderReadabilityDue {
  provider: WorkerProviderId;
  reason: ProviderUnreadableReason;
  firstUnreadableAt: string;
  unreadableMs: number;
  fix: string;
}

export interface ProviderReadabilityRestored {
  provider: WorkerProviderId;
  reason: ProviderUnreadableReason;
  firstUnreadableAt: string;
  restoredAt: string;
  outageMs: number;
  /** W1-T17652: the page this stretch opened, when one was recorded. */
  issueUrl?: string;
}

/** What the operator does about each reason class. A credential reason names re-signing in the daemon's home. */
export function providerUnreadableFix(provider: WorkerProviderId, reason: ProviderUnreadableReason, home?: string): string {
  if (reason === "authentication-unavailable") {
    return `Sign ${provider} in again in the daemon's home${home ? ` (${home})` : ""}: log in as the user the daemon runs as, ` +
      "so the credential it reads there is current.";
  }
  if (reason === "capacity-unavailable") {
    return `The ${provider} capacity read failed (request, network or timeout): check that ${provider} is reachable from the daemon host, ` +
      "then wait for the next read, or raise the reserve only if the account is genuinely short.";
  }
  return `The ${provider} account's capacity could not be read: wait for the window to reopen or raise the reserve, ` +
    `and if it stays unreadable sign ${provider} in again in the daemon's home${home ? ` (${home})` : ""}.`;
}

/**
 * Advance the per-provider outage ledger by one routing-status reading. PURE and idempotent over a repeated reading. Only
 * providers the reading itself calls enabled are judged (a policy-only write can retain a disabled provider's row), and a reading
 * with no provider rows (unknown, not-probed) changes nothing. Time is the READINGS' `observedAt`, never the wall clock, so
 * a status nobody rewrites cannot manufacture an hour. A provider the reading no longer enables loses its stretch silently.
 * It returns the stretches that are past the bound and not yet paged, and the paged stretches this reading ended.
 */
export function stepProviderReadability(
  prior: ProviderOutages,
  status: ProviderRoutingStatus,
  home?: string,
): { outages: ProviderOutages; due: ProviderReadabilityDue[]; restored: ProviderReadabilityRestored[] } {
  const outages: ProviderOutages = { ...prior };
  const due: ProviderReadabilityDue[] = [];
  const restored: ProviderReadabilityRestored[] = [];
  const observedMs = status.observedAt === undefined ? Number.NaN : Date.parse(status.observedAt);
  if (!Number.isFinite(observedMs) || status.providers === undefined || status.providers.length === 0) {
    return { outages, due, restored };
  }
  const enabled = status.policy?.routableProviders ?? status.enabledProviders ?? [];
  for (const provider of Object.keys(outages) as WorkerProviderId[]) {
    if (!enabled.includes(provider)) delete outages[provider];
  }
  for (const row of status.providers) {
    if (!enabled.includes(row.provider)) continue;
    const open = outages[row.provider];
    if (row.readable) {
      if (open?.paged) {
        restored.push({
          provider: row.provider, reason: open.reason, firstUnreadableAt: open.firstUnreadableAt,
          restoredAt: fixedClock(observedMs).iso(),
          outageMs: Math.max(0, observedMs - Date.parse(open.firstUnreadableAt)),
          ...(open.issueUrl === undefined ? {} : { issueUrl: open.issueUrl }),
        });
      }
      delete outages[row.provider];
      continue;
    }
    const reason = row.reason ?? "capacity-unreadable";
    const stretch: ProviderOutage = open ? { ...open, reason } : { firstUnreadableAt: fixedClock(observedMs).iso(), reason, paged: false };
    outages[row.provider] = stretch;
    const unreadableMs = observedMs - Date.parse(stretch.firstUnreadableAt);
    if (!stretch.paged && unreadableMs >= PROVIDER_UNREADABLE_PAGE_MS) {
      due.push({ provider: row.provider, reason, firstUnreadableAt: stretch.firstUnreadableAt, unreadableMs,
        fix: providerUnreadableFix(row.provider, reason, home) });
    }
  }
  return { outages, due, restored };
}

export function providerReadabilityPath(root: string): string {
  return join(root, "state", "provider-readability-watch.json");
}

/** Absent means no open stretch. An unreadable or malformed file also reads as none (a lost file restarts the hour, it never
 *  invents a page), but it comes back carrying its `reason` so the watch records it. */
function readOutages(root: string): { outages: ProviderOutages; reason?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(providerReadabilityPath(root), "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { outages: {} } : { outages: {}, reason: String((error as Error)?.message ?? error).slice(0, 300) };
  }
  const outages: ProviderOutages = {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { outages, reason: "outage state is not an object" };
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const provider = providerId(key);
    const row = value as Partial<ProviderOutage> | null;
    if (!provider || !row || typeof row !== "object") continue;
    if (typeof row.firstUnreadableAt !== "string" || !Number.isFinite(Date.parse(row.firstUnreadableAt))) continue;
    const reason = row.reason === "authentication-unavailable" || row.reason === "capacity-unavailable" ? row.reason : "capacity-unreadable";
    outages[provider] = { firstUnreadableAt: row.firstUnreadableAt, reason, paged: row.paged === true,
      ...(typeof row.issueUrl === "string" && row.issueUrl.startsWith("https://") ? { issueUrl: row.issueUrl } : {}) };
  }
  return { outages };
}

function writeOutages(root: string, outages: ProviderOutages): void {
  const path = providerReadabilityPath(root);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(outages), { mode: 0o600 });
  renameSync(tmp, path);
}

export interface ProviderReadabilityWatchPorts {
  root: string;
  /** Opens the escalation; a throw leaves the stretch unpaged so the next look retries it. */
  raise: (due: ProviderReadabilityDue) => unknown | Promise<unknown>;
  /** W1-T17652: closes a recorded page once its provider reads again; absent, pages stay open as before. */
  close?: (url: string, comment: string) => void | Promise<void>;
  log: (step: string, fields: Record<string, unknown>) => void;
  home?: string;
  read?: (root: string) => ProviderRoutingStatus;
}

/**
 * W1-T15495: one look at the routing status. It REPORTS ONLY: it reads the status file, and writes its own outage file,
 * escalations and ledger rows -- never a routing status, policy, park or eligibility input.
 */
export async function watchProviderReadability(ports: ProviderReadabilityWatchPorts): Promise<void> {
  const status = (ports.read ?? ((root: string) => readProviderRoutingStatus(root)))(ports.root);
  const { outages: before, reason: unreadable } = readOutages(ports.root);
  if (unreadable !== undefined) ports.log("provider.readability_state_unreadable", { reason: unreadable });
  const { outages, due, restored } = stepProviderReadability(before, status, ports.home);
  for (const item of due) {
    try {
      const url = await ports.raise(item);
      outages[item.provider] = { firstUnreadableAt: item.firstUnreadableAt, reason: item.reason, paged: true,
        ...(typeof url === "string" && url.startsWith("https://") ? { issueUrl: url } : {}) };
    } catch (error) {
      ports.log("provider.unreadable_escalation_failed", { provider: item.provider, reason: String((error as Error)?.message ?? error).slice(0, 300) });
    }
  }
  for (const item of restored) {
    ports.log(PROVIDER_READABLE_RESTORED_STEP, {
      provider: item.provider, reason_class: item.reason, first_unreadable_at: item.firstUnreadableAt,
      restored_at: item.restoredAt, outage_ms: item.outageMs,
    });
    if (item.issueUrl === undefined || !ports.close) continue;
    try {
      await ports.close(item.issueUrl, `W1-T17652: ${item.provider} reads again at ${item.restoredAt} after ` +
        `${Math.round(item.outageMs / 60_000)} min. Closing automatically; a fresh outage opens its own page.`);
      ports.log("provider.unreadable_page_closed", { provider: item.provider, issue_url: item.issueUrl });
    } catch (error) {
      // deliberate: a failed close leaves the page for the operator; the stretch is over either way.
      ports.log("provider.unreadable_page_close_failed", { provider: item.provider, issue_url: item.issueUrl,
        reason: String((error as Error)?.message ?? error).slice(0, 300) });
    }
  }
  if (JSON.stringify(outages) === JSON.stringify(before)) return;
  try {
    writeOutages(ports.root, outages);
  } catch (error) {
    ports.log("provider.readability_state_write_failed", { reason: String((error as Error)?.message ?? error).slice(0, 300) });
  }
}

/** Runs {@link watchProviderReadability} beside a read the daemon already makes, at most once per interval, and never throws into it. */
export function withProviderReadabilityWatch<T>(
  read: () => T | Promise<T>,
  watch: () => Promise<void>,
  opts: { clock?: Clock; intervalMs?: number; onFault?: (error: unknown) => void } = {},
): () => Promise<T> {
  const clock = opts.clock ?? systemClock;
  const intervalMs = opts.intervalMs ?? PROVIDER_READABILITY_WATCH_INTERVAL_MS;
  let running = false;
  let lastMs = Number.NEGATIVE_INFINITY;
  return async () => {
    const value = await read();
    if (running || clock.now() - lastMs < intervalMs) return value;
    running = true;
    lastMs = clock.now();
    try {
      await watch();
    } catch (error) {
      // A watch fault (an unwritable state dir) must never fail the freshness read it rides beside.
      opts.onFault?.(error);
    } finally {
      running = false;
    }
    return value;
  };
}
