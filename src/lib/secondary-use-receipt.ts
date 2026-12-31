/**
 * W1-T11682 — THE NATIVE SECONDARY-USE AUTHORITY GATE for private offline model evaluation.
 *
 * `field-trials-consent-v1` grants only aggregate/public RELEASE of reviewed aggregates; it is not data-use
 * consent, so it can never authorize reading private inputs for evaluation. Private evaluation needs a native
 * `secondary-use-receipt-v1` that a PRE-EXISTING host authority authenticates (issuer, owner, source, purpose,
 * offline aggregate-only boundary) and whose CURRENT revocation state it reports. No such host capability is
 * provisioned today: `probeHostSecondaryUse` reports it absent, and every production opt-in returns NOT_RUN
 * before any private path is resolved or read. This module creates no trust root, key, allowlist or registry.
 */
export const SECONDARY_USE_RECEIPT_VERSION = "secondary-use-receipt-v1" as const;
export const PRIVATE_OFFLINE_EVAL_PURPOSE = "private-offline-model-evaluation" as const;
/** PRIMARY CONTROL: how stale the authority's revocation check may be before the grant is not current. */
export const REVOCATION_MAX_AGE_MS = 5 * 60 * 1000;

/** `FIELD_TRIALS_CONSENT_VERSION` in field-trials-flow.ts, spelled here because that module imports this one. */
const PUBLIC_AGGREGATE_CONSENT_VERSION = "field-trials-consent-v1";
/** A bound digest: exactly 64 lower-case hex characters (sha256). */
export const SECONDARY_USE_DIGEST_RE = /^[0-9a-f]{64}$/;

export interface BoundDigests { snapshot: string; analysisInput: string; corpus: string }

/** What the host authority answers for one receipt — authenticated by IT, never read from the receipt. */
export interface SecondaryUseAuthorityAnswer {
  authenticated: boolean;
  receiptId: string;
  issuer: string;
  owner: string;
  source: string;
  purpose: string;
  boundary: { analysis: string; output: string; egress: string };
  revocation: { state: "active" | "revoked"; checkedAt: string };
  digests: BoundDigests;
}

/** The host's authority capability: it authenticates a receipt and reads its revocation state NOW. */
export interface SecondaryUseAuthority {
  verify(receipt: Readonly<Record<string, unknown>>, nowIso: string): Promise<SecondaryUseAuthorityAnswer>;
}

/** The host's secure resolver: it resolves an input by its bound digest, never by a caller-named path. */
export interface PrivateOfflineResolver {
  open(input: { role: keyof BoundDigests; digest: string }): Promise<Uint8Array>;
}

export type HostSecondaryUse = { state: "absent"; reason: string }
  | { state: "provisioned"; authority: SecondaryUseAuthority; resolver: PrivateOfflineResolver };

/**
 * The production probe for the host's secondary-use capability. None is provisioned on this host, and this
 * repository may not invent one (no chat authorization, GitHub role, public consent or caller verifier stands in).
 */
export function probeHostSecondaryUse(): HostSecondaryUse {
  return { state: "absent", reason: "secondary-use-authority-not-provisioned" };
}

/** A grant only `verifySecondaryUseReceipt` can mint: membership in a private set, not a structural shape. */
export interface VerifiedSecondaryUse {
  readonly receiptId: string;
  readonly digests: Readonly<BoundDigests>;
  readonly verifiedAt: string;
}
const minted = new WeakSet<object>();

export function isVerifiedSecondaryUse(value: unknown): value is VerifiedSecondaryUse {
  return typeof value === "object" && value !== null && minted.has(value);
}

export type SecondaryUseVerdict = { state: "verified"; grant: VerifiedSecondaryUse }
  | { state: "NOT_RUN"; reason: string }
  | { state: "refused"; reason: string };

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function digestsOf(value: unknown): BoundDigests | null {
  const digests = typeof value === "object" && value !== null ? value as Record<string, unknown> : null;
  const out = { snapshot: digests?.snapshot, analysisInput: digests?.analysisInput, corpus: digests?.corpus };
  return Object.values(out).every((digest) => typeof digest === "string" && SECONDARY_USE_DIGEST_RE.test(digest)) ? out as BoundDigests : null;
}

/**
 * Verify a native secondary-use receipt against the host authority. Absent authority is NOT_RUN before the
 * receipt is even inspected; the public aggregate consent is refused by shape; every scope field, the current
 * revocation and the exact bound digests must come from the authority's authenticated answer. A receipt-local
 * `revoked` field is never consulted.
 */
export async function verifySecondaryUseReceipt(receipt: unknown, authority: SecondaryUseAuthority | null,
  nowIso: string): Promise<SecondaryUseVerdict> {
  if (authority === null) return { state: "NOT_RUN", reason: "secondary-use-authority-absent" };
  const body = typeof receipt === "object" && receipt !== null && !Array.isArray(receipt) ? receipt as Record<string, unknown> : null;
  if (body?.version === PUBLIC_AGGREGATE_CONSENT_VERSION) return { state: "refused", reason: "aggregate-public-consent-is-not-secondary-use" };
  const claimed = digestsOf(body?.digests);
  if (body?.version !== SECONDARY_USE_RECEIPT_VERSION || !nonEmpty(body.receiptId) || claimed === null) {
    return { state: "refused", reason: "secondary-use-receipt-invalid" };
  }
  let answer: SecondaryUseAuthorityAnswer;
  try {
    answer = await authority.verify(Object.freeze({ ...body }), nowIso);
  } catch (error) {
    return { state: "refused", reason: `secondary-use-authority-unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (answer?.authenticated !== true || answer.receiptId !== body.receiptId
    || ![answer.issuer, answer.owner, answer.source].every(nonEmpty)) {
    return { state: "refused", reason: "secondary-use-authority-unauthenticated" };
  }
  if (answer.purpose !== PRIVATE_OFFLINE_EVAL_PURPOSE || answer.boundary?.analysis !== "offline"
    || answer.boundary.output !== "aggregate-only" || answer.boundary.egress !== "none") {
    return { state: "refused", reason: "secondary-use-scope-mismatch" };
  }
  const checkedAt = Date.parse(answer.revocation?.checkedAt ?? "");
  const now = Date.parse(nowIso);
  if (answer.revocation?.state !== "active") return { state: "refused", reason: "secondary-use-revoked" };
  if (!Number.isFinite(checkedAt) || !Number.isFinite(now) || checkedAt > now || now - checkedAt > REVOCATION_MAX_AGE_MS) {
    return { state: "refused", reason: "secondary-use-revocation-not-current" };
  }
  const bound = digestsOf(answer.digests);
  if (bound === null || (Object.keys(bound) as (keyof BoundDigests)[]).some((key) => bound[key] !== claimed[key])) {
    return { state: "refused", reason: "secondary-use-digest-binding-mismatch" };
  }
  const grant: VerifiedSecondaryUse = Object.freeze({ receiptId: body.receiptId, digests: Object.freeze(bound), verifiedAt: nowIso });
  minted.add(grant);
  return { state: "verified", grant };
}
