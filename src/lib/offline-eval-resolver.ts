/**
 * W1-T11682 — PRIVATE OFFLINE EVALUATION through the host's secure resolver, reachable only with a grant that
 * `verifySecondaryUseReceipt` minted. Every input is resolved BY ITS BOUND DIGEST and its bytes are hashed and
 * compared to that digest before anything is parsed; the output is digest-linked aggregate metadata only — no
 * case id, no raw row, no source text. No provider call, network egress, upload, training or publication.
 */
import { createHash } from "node:crypto";
import { isVerifiedSecondaryUse, type BoundDigests, type PrivateOfflineResolver } from "./secondary-use-receipt.js";

export const OFFLINE_EVAL_INPUT_VERSION = "offline-eval-input-v1" as const;
export const OFFLINE_EVAL_CORPUS_VERSION = "offline-eval-corpus-v1" as const;
export const OFFLINE_EVAL_AGGREGATE_VERSION = "offline-eval-aggregate-v1" as const;
/** A model cell under this many cases publishes no counts, so a single case cannot be read back out. */
export const OFFLINE_EVAL_MIN_CELL = 5;

const ROLES: (keyof BoundDigests)[] = ["snapshot", "analysisInput", "corpus"];

export interface OfflineEvalCell { model: string; n: number | null; pass: number | null; fail: number | null; suppressed: boolean }

export type OfflineEvalResult = {
  state: "evaluated";
  aggregate: { version: typeof OFFLINE_EVAL_AGGREGATE_VERSION; digests: BoundDigests; cases: number; cells: OfflineEvalCell[] };
} | { state: "refused"; reason: string };

function json(bytes: Uint8Array): Record<string, unknown> | null {
  const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Resolve, digest-check, then parse and aggregate. A grant not minted by the verifier, an unresolvable input or
 * any digest mismatch refuses before a single byte is parsed.
 */
export async function resolvePrivateOfflineEval(grant: unknown, resolver: PrivateOfflineResolver): Promise<OfflineEvalResult> {
  if (!isVerifiedSecondaryUse(grant)) return { state: "refused", reason: "secondary-use-grant-unverified" };
  const bytes = {} as Record<keyof BoundDigests, Uint8Array>;
  for (const role of ROLES) {
    try {
      bytes[role] = await resolver.open({ role, digest: grant.digests[role] });
    } catch (error) {
      return { state: "refused", reason: `private-input-unresolvable:${role}: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (createHash("sha256").update(bytes[role]).digest("hex") !== grant.digests[role]) {
      return { state: "refused", reason: `digest-mismatch:${role}` };
    }
  }
  let snapshot: Record<string, unknown> | null, input: Record<string, unknown> | null, corpus: Record<string, unknown> | null;
  try {
    [snapshot, input, corpus] = [json(bytes.snapshot), json(bytes.analysisInput), json(bytes.corpus)];
  } catch (error) {
    return { state: "refused", reason: `offline-eval-input-unparseable: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (snapshot === null || typeof snapshot.version !== "string") return { state: "refused", reason: "offline-eval-snapshot-invalid" };
  if (input?.version !== OFFLINE_EVAL_INPUT_VERSION || !Array.isArray(input.cases)) return { state: "refused", reason: "offline-eval-input-invalid" };
  if (corpus?.version !== OFFLINE_EVAL_CORPUS_VERSION || !Array.isArray(corpus.caseIds)) return { state: "refused", reason: "offline-eval-corpus-invalid" };
  const inCorpus = new Set(corpus.caseIds.filter((id): id is string => typeof id === "string"));
  const byModel = new Map<string, { n: number; pass: number; fail: number }>();
  let cases = 0;
  for (const raw of input.cases) {
    const row = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
    if (typeof row.caseId !== "string" || !inCorpus.has(row.caseId) || typeof row.model !== "string"
      || (row.outcome !== "pass" && row.outcome !== "fail")) continue;
    const cell = byModel.get(row.model) ?? { n: 0, pass: 0, fail: 0 };
    cell.n += 1;
    cell[row.outcome] += 1;
    byModel.set(row.model, cell);
    cases += 1;
  }
  const cells = [...byModel].sort(([a], [b]) => a.localeCompare(b)).map(([model, cell]) => cell.n < OFFLINE_EVAL_MIN_CELL
    ? { model, n: null, pass: null, fail: null, suppressed: true } : { model, ...cell, suppressed: false });
  return { state: "evaluated", aggregate: { version: OFFLINE_EVAL_AGGREGATE_VERSION, digests: { ...grant.digests }, cases, cells } };
}
