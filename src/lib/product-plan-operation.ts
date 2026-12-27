import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync,
  readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { acquireDrainLock, defaultIsPidAlive } from "./drain-lock.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { ghTextAsync } from "./github-transport.js";
import { acquireInflightLock, InflightLockError } from "./inflight-lock.js";
import { LEDGER_ROTATION_LOCK_SUFFIX } from "./ledger-path.js";
import { ledgerLivePath, ledgerRotationEntries, readLedgerUnionRawLinesAsync } from "./ledger-union.js";
import { isHumanHoldCandidate, type GhApiFetcher } from "./open-prs-rest.js";
import { ProductIntentStore } from "./product-intent-store.js";
import { readTargetRunnerConfig, type TargetRunnerConfig } from "./product-target-config.js";
import {
  productIdSchema, productRequestIdSchema, type ProductBrief, type ProductStoreCode, type StoredProduct,
} from "./product-intent.js";
import type { ProductRepositoryProvider } from "./product-repository.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { parseOwnerRepoFromRemoteUrl } from "./onboard/inventory.js";
import { parseRegisteredWorktrees, readRunLock } from "./worker.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export const PRODUCT_PLAN_OPERATION_VERSION = "product-plan-operation-v1" as const;
/** W1-T13875 PRIMARY CONTROL: the longest an operation's ledger evidence read may take before it answers "no evidence" (state unknown). */
export const PRODUCT_PLAN_LEDGER_READ_BOUND_MS = 15_000;
/** PRIMARY CONTROL: maintained quotas on the plan-operation journal; none of it grants spend or planning authority. */
export const PRODUCT_PLAN_OPERATION_LIMITS = { operations: 256, stateBytes: 2 * 1024 * 1024, briefBytes: 60 * 1024, evidenceBytes: 256 * 1024 } as const;

/** W1-T14675: the provenance reference a Console steering note carries, with the moment it was written. */
export const PRODUCT_STEER_REFERENCE_PREFIX = "console:repository-steer@";
const PRODUCED_PLAN_OUTCOMES = new Set(["proposed", "succeeded"]);

/**
 * W1-T14675 INVARIANT steer-can-add: the operator's steering notes that no plan has answered yet. A note is an
 * operator-provenance decision whose reference is {@link PRODUCT_STEER_REFERENCE_PREFIX}<ISO instant>; it is
 * unanswered when no plan evidence that produced a plan (proposed or succeeded) was observed after it. A plan
 * that was only queued, or failed, answers nothing, so the next request still steers.
 */
export function unansweredSteerNotes(product: Pick<StoredProduct, "brief" | "stageEvidence">): Array<{ key: string; value: string; at: string }> {
  const answered = product.stageEvidence
    .filter((entry) => entry.stage === "plan" && PRODUCED_PLAN_OUTCOMES.has(entry.outcome))
    .reduce((latest, entry) => Math.max(latest, Date.parse(entry.observedAt) || 0), 0);
  return (product.brief.decisions ?? []).flatMap((decision) => {
    const reference = decision.provenance.kind === "operator" ? decision.provenance.reference : undefined;
    if (reference === undefined || !reference.startsWith(PRODUCT_STEER_REFERENCE_PREFIX)) return [];
    const at = reference.slice(PRODUCT_STEER_REFERENCE_PREFIX.length);
    const ms = Date.parse(at);
    return Number.isFinite(ms) && ms > answered ? [{ key: decision.key, value: decision.value, at }] : [];
  });
}

/**
 * W1-T14675: the plan mode for a product. A target with no plan is `create`. A target with a plan is `clarify`,
 * which only rewrites tasks that exist, unless the operator has steered since the last produced plan: then it is
 * `create`, whose PROPOSED arm adds the tasks the new direction needs (and may rewrite the ones it changes).
 */
export function productPlanModeFor(product: Pick<StoredProduct, "brief" | "stageEvidence">, targetHasPlan: boolean): "create" | "clarify" {
  if (!targetHasPlan) return "create";
  return unansweredSteerNotes(product).length > 0 ? "create" : "clarify";
}

/** Names a durable, reviewed handoff: the target task's `origin:` must carry exactly this (or an explicit association). */
export const productPlanOrigin = (productId: string, planEvidenceId: string) => `product-plan#${productId}/${planEvidenceId}`;

/** W1-T14524: the fleet's own review publisher, trusted when no reviewer login is configured (reviewer-health.ts does the same). */
export const DEFAULT_PRODUCT_PLAN_REVIEWER_LOGIN = "remudero-fleet[bot]";

/**
 * W1-T14524: the one login whose `remudero-review` status a product plan check trusts. An explicit value wins, and an
 * explicit "" trusts no one. Otherwise the configured reviewer login, else {@link DEFAULT_PRODUCT_PLAN_REVIEWER_LOGIN}:
 * with no login configured (the documented "dark" default) the check used to trust nobody and refused every plan.
 */
export function productPlanTrustedReviewer(explicit: string | undefined, configured: string | undefined): string {
  if (explicit !== undefined) return explicit.trim();
  return configured?.trim() || DEFAULT_PRODUCT_PLAN_REVIEWER_LOGIN;
}

/** The reviewed task's design must carry the complete approved input the implementation worker consumes. */
export const productCasePlanText = (brief: ProductBrief) => `Approved product brief:\n${JSON.stringify(brief, (_key, value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value, 2)}`;

const layout = resolveRepoLayout(sep, () => undefined);
const shardDirectory = relative(layout.root, join(layout.planDir, "tasks.d")).split(sep).join("/");
const masterPlanFile = relative(layout.root, layout.masterPlan).split(sep).join("/");
const planMonolithFile = relative(layout.root, layout.planMonolith).split(sep).join("/");
const digest = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const sha = /^[a-f0-9]{40}$/;
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

type GhText = (args: string[], opts?: { maxBuffer?: number; timeout?: number }) => Promise<string>;

// ── (4)+(5) ONE verification rule ─────────────────────────────────────────────────────────────────────────────

/** A frozen explicit link from a pre-existing task to this product's plan. It never rewrites that task's own origin. */
export interface ProductPlanAssociation { taskId: string; origin: string; pullRequest: number; head: string; merge: string }
export interface ProductPlanReceipt { head: string; reviewedHead: string; merge: string; url: string; review: "native-status" | "github-approval" }
export type ProductPlanRefusal = "plan_not_approved" | "task_stale" | "budget_exceeded" | "provider_unreadable";
export type ProductPlanVerdict =
  | { ok: true; value: { receipt?: ProductPlanReceipt; association?: ProductPlanAssociation }; code?: never; reason?: never }
  | { ok: false; code: ProductPlanRefusal; value?: never; reason?: string };

export interface ProductPlanVerification {
  product: Pick<StoredProduct, "id" | "brief" | "repository" | "stageEvidence">;
  planEvidenceId: string;
  taskId: string;
  /** `record`: the first verification, which may mint an association. `admit`: a re-check, which requires it already recorded. */
  purpose: "record" | "admit";
  /** The merged plan PR whose receipts are read. Omitted only for a plan record a trusted writer already verified. */
  pullRequest?: number;
  /** The target's CURRENT default-branch head: the task is read there, so any post-review drift refuses. */
  targetHead: string;
  /** The task as the build consumer already read it (origin and budget); the receipts' own current task is the fallback. */
  task?: { origin: string | undefined; budgetUsd: number | undefined };
  text?: GhText;
  /** The login a genuine remudero-review status is posted by; defaults to the reviewer identity the fleet is configured with. */
  trustedReviewer?: string;
}

/** The references a plan record carries to make an association explicit, or `undefined` when the origin cannot be labelled. */
export function productPlanAssociationReferences(association: ProductPlanAssociation, repo: { owner: string; name: string }) {
  const base = `https://github.com/${repo.owner}/${repo.name}`;
  const pull = `${base}/pull/${association.pullRequest}`;
  const labels = [
    { label: `Association ${association.taskId}`, url: pull }, { label: `Original origin ${association.origin}`, url: pull },
    { label: `Association head ${association.head}`, url: `${base}/commit/${association.head}` },
    { label: `Association merge ${association.merge}`, url: `${base}/commit/${association.merge}` },
  ];
  return labels.every((item) => item.label.length <= 120) ? labels : undefined;
}
const associationRecorded = (product: ProductPlanVerification["product"], planEvidenceId: string,
  want: Pick<ProductPlanAssociation, "taskId" | "origin"> & Partial<ProductPlanAssociation>, repo: { owner: string; name: string }) => {
  const item = product.stageEvidence.find((entry) => entry.id === planEvidenceId && entry.stage === "plan" && entry.outcome === "succeeded");
  if (!item) return false;
  const base = `https://github.com/${repo.owner}/${repo.name}`;
  const has = (label: string, url?: string) => item.references.some((ref) => ref.label === label && (url === undefined || ref.url === url));
  const pull = want.pullRequest === undefined ? undefined : `${base}/pull/${want.pullRequest}`;
  // Without receipts only the task and its original origin can be compared; with them, the exact PR, head and merge too.
  return has(`Association ${want.taskId}`, pull) && has(`Original origin ${want.origin}`, pull) &&
    (want.head === undefined || has(`Association head ${want.head}`, `${base}/commit/${want.head}`)) &&
    (want.merge === undefined || has(`Association merge ${want.merge}`, `${base}/commit/${want.merge}`));
};

const planFilesSchema = z.array(z.object({ filename: z.string(), status: z.string().optional() }));
const sliceTasksSchema = z.array(z.object({ id: z.string(), depends_on: z.array(z.string()).optional(), design: z.string().optional() }));
const CORE_SLICE_LINE = /^[ \t]*Core slice:[ \t]*\S/m;

/**
 * W1-T14599: why the tasks a plan pull request adds are refused, or `undefined`. Its first free task (the lowest id that
 * waits on no other added task) must name a core slice. A plan that only rewrites tasks adds none and is not judged.
 */
async function coreSliceRefusal(files: z.infer<typeof planFilesSchema>, read: (path: string) => Promise<string>): Promise<string | undefined> {
  const added: z.infer<typeof sliceTasksSchema> = [];
  for (const file of files) {
    if (file.status === "added" && isPlanTaskFile(file.filename)) added.push(...sliceTasksSchema.parse(parseYaml(await read(file.filename))));
  }
  const ids = new Set(added.map((task) => task.id));
  const [first] = added.filter((task) => (task.depends_on ?? []).every((id) => !ids.has(id))).sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  return first === undefined || CORE_SLICE_LINE.test(first.design ?? "") ? undefined
    : `first free task ${first.id} names no core slice; add a "Core slice:" line to its design`;
}

/**
 * The ONE plan rule both {@link ProductCaseService} and `ProductBuildService.start` apply. With a pull request it reads
 * GitHub through the bounded default transport and requires: the PR merged into the verified repository's default branch;
 * the native contract (a trusted `remudero-review` success at the exact head, resolved through its poster, on a plan-only PR); no standing CHANGES_REQUESTED review or human hold; one task content at the reviewed
 * head, the merge and the current target head; the complete approved brief in its design; when first recorded, a core slice
 * in the first free task the pull request adds ({@link coreSliceRefusal}). Always: the task's origin is this
 * plan's, or an explicit recorded association; its budget fits the product's resource envelope. Nothing is waived: foreign,
 * stale, missing or ambiguous receipts refuse, and an unreadable source is never read as "approved".
 */
export async function verifyProductPlanEvidence(input: ProductPlanVerification): Promise<ProductPlanVerdict> {
  const repo = input.product.repository;
  const refuse = (code: ProductPlanRefusal): ProductPlanVerdict => ({ ok: false, code });
  if (!repo) return refuse("plan_not_approved");
  const text = input.text ?? ghTextAsync;
  const slug = `repos/${repo.owner}/${repo.name}`;
  const api = (path: string, raw = false) => text(["api", path, ...(raw ? ["-H", "Accept: application/vnd.github.raw+json"] : [])], { maxBuffer: 1024 * 1024, timeout: 20_000 });
  const expectedOrigin = productPlanOrigin(input.product.id, input.planEvidenceId);
  const taskRefusal: ProductPlanRefusal = input.task === undefined ? "plan_not_approved" : "task_stale";
  let receipt: ProductPlanReceipt | undefined;
  let current: { origin?: string; budget_usd?: number; design: string } | undefined;
  try {
    if (input.pullRequest !== undefined) {
      const pull = z.object({ number: revision, merged_at: z.string().nullable(), merge_commit_sha: z.string().regex(sha).nullable(),
        mergeable: z.boolean().nullable().optional(), mergeable_state: z.string().optional(),
        base: z.object({ ref: z.string(), repo: z.object({ id: revision }) }), head: z.object({ sha: z.string().regex(sha) }) })
        .parse(JSON.parse(await api(`${slug}/pulls/${input.pullRequest}`)));
      const reviews = z.array(z.object({ state: z.string(), commit_id: z.string(), user: z.object({ login: z.string() }).nullable() }))
        .parse(JSON.parse(await api(`${slug}/pulls/${input.pullRequest}/reviews?per_page=100`)));
      const latest = new Map<string, { state: string; commit_id: string }>();
      for (const review of reviews) if (review.user && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) latest.set(review.user.login, review);
      if (reviews.length >= 100 || pull.number !== input.pullRequest || !pull.merged_at || !pull.merge_commit_sha || pull.base.repo.id !== repo.id ||
        pull.base.ref !== repo.defaultBranch || [...latest.values()].some((review) => review.state === "CHANGES_REQUESTED")) return refuse("plan_not_approved");
      const files = planFilesSchema.parse(JSON.parse(await api(`${slug}/pulls/${input.pullRequest}/files?per_page=100`)));
      // Manual approval can withdraw a human hold; it never substitutes for the filed native plan protocol.
      const { readReviewStatusEntry, resolveReviewProvenance, REVIEWER_IDENTITY_ENV } = await import("./review.js");
      const trusted = productPlanTrustedReviewer(input.trustedReviewer, process.env[REVIEWER_IDENTITY_ENV]);
      if (!trusted || files.length >= 100 || !files.every((file) => file.filename.startsWith("plan/") || file.filename === masterPlanFile)) return refuse("plan_not_approved");
      const fetcher: GhApiFetcher = async (args) => JSON.parse(await text(args, { maxBuffer: 1024 * 1024, timeout: 20_000 })) as unknown;
      const entry = await readReviewStatusEntry(repo.owner, repo.name, pull.head.sha, fetcher);
      if (resolveReviewProvenance(entry, trusted) !== "success") return refuse("plan_not_approved");
      const review = "native-status" as const;
      if (isHumanHoldCandidate({ autoMergeArmed: false, isPlanFiling: true, checksState: "green", reviewState: "success",
        mergeable: pull.mergeable ?? undefined, mergeableState: pull.mergeable_state, changedFiles: files.map((file) => file.filename) })) return refuse("plan_not_approved");
      const names = z.array(z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+$/) })).parse(JSON.parse(await api(`${slug}/contents/${shardDirectory}?ref=${input.targetHead}`)));
      const shard = names.find((entry) => entry.name.startsWith(`${input.taskId}-`) && entry.name.endsWith(".yaml"));
      if (!shard) return refuse("plan_not_approved");
      const shardPath = `${shardDirectory}/${shard.name}`;
      if (!files.some((file) => file.filename === shardPath)) return refuse("plan_not_approved");
      const tasks = z.array(z.object({ id: z.string(), origin: z.string().optional(), design: z.string(), budget_usd: z.number().optional() }).passthrough());
      const read = async (ref: string) => tasks.parse(parseYaml(await api(`${slug}/contents/${shardPath}?ref=${ref}`, true))).find((task) => task.id === input.taskId);
      const [now, reviewed, merged] = [await read(input.targetHead), await read(pull.head.sha), await read(pull.merge_commit_sha)];
      if (!now || !reviewed || !merged || digest(now) !== digest(reviewed) || digest(now) !== digest(merged) ||
        !now.design.includes(productCasePlanText(input.product.brief))) return refuse("plan_not_approved");
      // Judged once, at the first record: an admission never re-judges a plan that is already recorded.
      const reason = input.purpose === "record"
        ? await coreSliceRefusal(files, (path) => api(`${slug}/contents/${path}?ref=${pull.head.sha}`, true)) : undefined;
      if (reason !== undefined) return { ok: false, code: "plan_not_approved", reason };
      current = now;
      receipt = { head: input.targetHead, reviewedHead: pull.head.sha, merge: pull.merge_commit_sha, url: `https://github.com/${repo.owner}/${repo.name}/pull/${input.pullRequest}`, review };
    }
  } catch (error) {
    // A GitHub read or parse that failed is its own refusal: an unreadable receipt is never "approved" and never "absent".
    void error; return refuse("provider_unreadable");
  }
  const task = input.task ?? (current ? { origin: current.origin, budgetUsd: current.budget_usd } : undefined);
  if (!task) return refuse("plan_not_approved");
  let association: ProductPlanAssociation | undefined;
  if (task.origin !== expectedOrigin) {
    // A legitimate pre-existing task keeps its own origin and id: it passes only through an explicit, exact association.
    if (task.origin === undefined || (input.pullRequest !== undefined && !(current?.design ?? "").includes(expectedOrigin))) return refuse(taskRefusal);
    const exact: ProductPlanAssociation | undefined = receipt && input.pullRequest !== undefined
      ? { taskId: input.taskId, origin: task.origin, pullRequest: input.pullRequest, head: receipt.reviewedHead, merge: receipt.merge } : undefined;
    if (input.purpose === "record") {
      if (!exact || !productPlanAssociationReferences(exact, repo)) return refuse(taskRefusal);
      association = exact;
    } else if (!associationRecorded(input.product, input.planEvidenceId, exact ?? { taskId: input.taskId, origin: task.origin }, repo)) return refuse(taskRefusal);
  }
  const budget = input.product.brief.resourceEnvelope?.budgetUsd;
  if (budget === undefined || task.budgetUsd === undefined || task.budgetUsd > budget) return refuse("budget_exceeded");
  return { ok: true, value: { ...(receipt ? { receipt } : {}), ...(association ? { association } : {}) } };
}

// ── (1)-(3) the durable saved-product plan operation ─────────────────────────────────────────────────────────

export const productPlanProposalSchema = z.object({
  requestId: productRequestIdSchema, productId: productIdSchema, expectedRevision: revision, expectedObjectiveRevision: revision,
}).strict();
export type ProductPlanProposal = z.infer<typeof productPlanProposalSchema>;

/** The ledger task id a hand-off's `ratify.cli_*` rows carry; panel-graph.ts's productPlan gateway writes the same string. */
export const productPlanLedgerTaskId = (operationId: string) => `product-plan:${operationId}`;

export type ProductPlanState = "pending" | "proposed" | "refused" | "unknown" | "changed-brief" | "stale-target";
export interface ProductPlanObservation {
  operationId: string; state: ProductPlanState; mode: "create" | "clarify"; planEvidenceId: string;
  repository: { id: number; owner: string; name: string }; targetHead: string;
  revision: number; objectiveRevision: number; briefDigest: string; requestedAt: string; proposal?: string;
  /** Observational only: never read by verification, product-case admission or build admission. */
  requirementCoverage?: ProductPlanRequirementCoverage;
}
// ── observational requirement coverage (W1-T11394) ───────────────────────────────────────────────────────────

export const PRODUCT_PLAN_COVERAGE_VERSION = "product-plan-requirement-coverage-v1" as const;
export const PRODUCT_PLAN_COVERAGE_MAP_VERSION = "product-plan-requirement-map-v1" as const;
/** PRIMARY CONTROL: bounds on one coverage report; excerpts are untrusted text and every read is capped. */
export const PRODUCT_PLAN_COVERAGE_LIMITS = { items: 64, excerptChars: 240, entries: 64, rationaleChars: 300, referenceChars: 500,
  mapBytes: 64 * 1024, shardBytes: 256 * 1024, tasks: 32, taskNameChars: 80 } as const;
/** Where a proposing plan run may commit its one optional mapping report. */
export const productPlanCoveragePath = (planEvidenceId: string) => `plan/requirement-coverage/${planEvidenceId}.json`;

export type ProductPlanCoverageItemKind = "idea" | "constraint" | "decision";
export interface ProductPlanCoverageItem { pointer: string; kind: ProductPlanCoverageItemKind; excerpt: string; textDigest: string }
export type ProductPlanCoverageMappingReason = "no-proposal" | "brief-unavailable" | "transport-unreadable" | "report-absent"
  | "report-invalid" | "report-incompatible" | "snapshot-unresolved";
export type ProductPlanCoverageEntryState = "linked" | "unmapped" | "deferred" | "coverage-unavailable" | "reference-unresolved";
export interface ProductPlanCoverageEntry { pointer: string; state: ProductPlanCoverageEntryState; taskId?: string; proof?: string; rationale?: string }
export interface ProductPlanRequirementCoverage {
  version: typeof PRODUCT_PLAN_COVERAGE_VERSION;
  /** Structure only: no link is tested, implemented, exhaustive or semantically reviewed. */
  basis: "structural-unreviewed";
  reportId: string;
  binding: { operationId: string; briefDigest: string; objectiveRevision: number; targetHead: string };
  source: { state: "available" | "source-unavailable" };
  inventory: { state: "available" | "inventory-unavailable"; exhaustive: false; digest?: string; itemCount: number; items: ProductPlanCoverageItem[] };
  mapping: { state: "available" | "mapping-unavailable"; reason?: ProductPlanCoverageMappingReason; head?: string; snapshotDigest?: string; reportDigest?: string };
  entries: ProductPlanCoverageEntry[];
  counts: { linked: number; unmapped: number; deferred: number; unresolved: number };
}

const excerptOf = (value: string) => value.length > PRODUCT_PLAN_COVERAGE_LIMITS.excerptChars
  ? `${value.slice(0, PRODUCT_PLAN_COVERAGE_LIMITS.excerptChars - 1)}…` : value;
/** The brief's explicit typed fields, source-relative. Free-form idea text stays ONE nonexhaustive item; nothing is extracted from prose. */
export function productPlanCoverageInventory(brief: ProductBrief): ProductPlanCoverageItem[] {
  const item = (pointer: string, kind: ProductPlanCoverageItemKind, text: string): ProductPlanCoverageItem =>
    ({ pointer, kind, excerpt: excerptOf(text), textDigest: digest(text) });
  return [item("/idea", "idea", brief.idea),
    ...(brief.constraints ?? []).map((text, index) => item(`/constraints/${index}`, "constraint", text)),
    ...(brief.decisions ?? []).map((entry, index) => item(`/decisions/${index}`, "decision", `${entry.key}: ${entry.value}`))]
    .slice(0, PRODUCT_PLAN_COVERAGE_LIMITS.items);
}
const inventoryDigest = (items: ProductPlanCoverageItem[]) => digest({ version: PRODUCT_PLAN_COVERAGE_VERSION, items: items.map((entry) => [entry.pointer, entry.textDigest]) });

const coverageMapSchema = z.object({
  version: z.literal(PRODUCT_PLAN_COVERAGE_MAP_VERSION), operationId: hex64Schema(), briefDigest: hex64Schema(), objectiveRevision: revision,
  targetHead: z.string().regex(sha), inventoryDigest: hex64Schema(),
  entries: z.array(z.object({
    source: z.string().min(1).max(64), status: z.enum(["linked", "deferred"]),
    taskId: z.string().min(1).max(PRODUCT_PLAN_COVERAGE_LIMITS.taskNameChars).regex(/^[A-Za-z0-9_.-]+$/).optional(),
    proof: z.string().min(1).max(PRODUCT_PLAN_COVERAGE_LIMITS.referenceChars).optional(),
    rationale: z.string().min(1).max(PRODUCT_PLAN_COVERAGE_LIMITS.rationaleChars).optional(),
  }).strict()).max(PRODUCT_PLAN_COVERAGE_LIMITS.entries),
}).strict();
function hex64Schema() { return z.string().regex(/^[a-f0-9]{64}$/); }
export type ProductPlanOperationCode = ProductStoreCode
  | "repository_missing" | "repository_not_found" | "repository_conflict" | "provider_unreadable"
  | "target_not_enrolled" | "target_unreadable" | "runner_missing" | "bootstrap_unverified"
  | "runner_config_missing" | "runner_config_invalid"
  | "envelope_missing" | "handoff_unavailable" | "task_stale";
export type ProductPlanOperationResult =
  | { ok: true; value: { observation: ProductPlanObservation; replayed: boolean }; code?: never }
  | { ok: false; code: ProductPlanOperationCode; value?: never; detail?: string };

export interface PlanRepository { id: number; owner: string; name: string; defaultBranch: string }
/** The two target reads this operation needs; `ProductBuildTarget` satisfies it, and nothing here imports it. */
export interface PlanTargetPort {
  inspect(repository: PlanRepository): Promise<{ enrolled: boolean | undefined; head: string | undefined; readmeOnly: boolean | undefined }>;
  runnerRegistered(repository: PlanRepository): boolean;
}
export type PlanHandoffOutcome = "queued" | "refused" | "unknown";
export interface PlanHandoffPort {
  productPlan?(target: { operationId: string; mode: "create" | "clarify"; brief: string; repoRoot: string }): Promise<{ outcome: PlanHandoffOutcome }>;
  /** Accepted calls register synchronously under their ledger task id before returning their promise. */
  inFlight?(taskId: string): boolean;
}

export interface ProductPlanOperationOptions {
  root?: string;
  store?: ProductIntentStore;
  provider: Pick<ProductRepositoryProvider, "read">;
  target: PlanTargetPort;
  bootstrapConfirmed: (product: Pick<StoredProduct, "stageEvidence">, inspected: { head: string | undefined; readmeOnly: boolean | undefined }) => boolean;
  /** The public gateway port. Without its owned fresh-source runner the operation refuses before it journals anything. */
  gateway?: PlanHandoffPort;
  /** The core ledger the gateway's `ratify.cli_*` rows and the native plan run's own rows land in. */
  ledgerPath?: string;
  /** The verified managed checkout of the target repository, or `undefined` when it is not there. */
  checkout: (repository: PlanRepository, targetHead: string) => string | undefined | Promise<string | undefined>;
  /** Reads the target's runner configuration at the frozen head; the committed-tree reader unless a test supplies one. */
  runnerConfig?: (checkout: string, targetHead: string) => Promise<TargetRunnerConfig>;
  text?: GhText;
  clock?: Clock;
  isAlive?: (pid: number) => boolean;
  /** W1-T13875: overrides PRODUCT_PLAN_LEDGER_READ_BOUND_MS; a test seam for the bounded evidence read. */
  ledgerReadBoundMs?: number;
  /** W1-T13875: test seam for the evidence reader. */
  readLedgerLines?: (stateDir: string, opts: { sinceTs: string; untilMs?: number; refuseIncomplete: true; keep: (line: string) => boolean }) =>
    Promise<{ ok: boolean; rawLines: readonly string[] }>;
  sync?: (fd: number) => void;
}

const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const modeSchema = z.enum(["create", "clarify"]);
// `settled`: a legacy refusal whose hand-off window shows no run, so nothing ran.
const finalEvidenceSchema = z.object({
  exited: z.boolean(), failed: z.boolean(), opened: z.string().max(512).optional(), settled: z.literal(true).optional(),
}).strict().refine((seen) => seen.exited || seen.failed || seen.opened !== undefined || seen.settled === true);
type LedgerEvidence = z.infer<typeof finalEvidenceSchema> & { pid?: number };
type LedgerRead = LedgerEvidence | "unread";
type EvidenceRead = LedgerRead | "expired";
const recordSchema = z.object({
  operationId: hex64, productId: productIdSchema, revision, objectiveRevision: revision, briefDigest: hex64,
  repository: z.object({ id: revision, owner: z.string().min(1).max(64), name: z.string().min(1).max(128) }).strict(),
  targetHead: z.string().regex(sha), mode: modeSchema, planEvidenceId: z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/),
  command: z.object({ verb: z.literal("plan"), mode: modeSchema, repoRoot: z.string().min(1).max(1024), briefBytes: z.number().int().positive(), briefDigest: hex64 }).strict(),
  requestedAt: z.string().datetime(),
  // "exited" is a nonzero child exit, which the gateway reports as refused. `beforeLaunch` marks a refusal where nothing
  // ran; a "refused" saved before this marker existed may be either, so only its hand-off window is read, once.
  handoff: z.object({ outcome: z.enum(["queued", "refused", "exited", "unknown"]), at: z.string().datetime(), beforeLaunch: z.literal(true).optional() }).strict().optional(),
}).strict();
type Record_ = z.infer<typeof recordSchema>;
const journalSchema = z.object({
  version: z.literal(PRODUCT_PLAN_OPERATION_VERSION), ownerKey: hex64,
  operations: z.record(hex64, recordSchema), requests: z.record(hex64, z.object({ operationId: hex64, payloadDigest: hex64 }).strict()),
}).strict();
type Journal = z.infer<typeof journalSchema>;
/** Final evidence lives beside the journal, so a journal at its byte limit still keeps what was read. */
const keptSchema = z.object({
  version: z.literal(PRODUCT_PLAN_OPERATION_VERSION), ownerKey: hex64, evidence: z.record(hex64, finalEvidenceSchema),
}).strict();
type Kept = z.infer<typeof keptSchema>;
interface Paths { directory: string; state: string; kept: string; ownerKey: string }

type LedgerSubject = Pick<Record_, "operationId" | "mode" | "repository" | "requestedAt"> & { briefDigest: string; untilTs?: string };
const keepEvidenceLine = (taskId: string) => (line: string) =>
  line.includes(taskId) || line.includes("plan.start") || line.includes("pr.opened");
const runLedgerReader = promisify(execFile);
// Resolved on use, not at load: a CommonJS bundle of this module shims import.meta.url but not import.meta.resolve.
const ledgerReaderLoader = (): string => import.meta.resolve("tsx");
const ledgerReaderEntry = fileURLToPath(import.meta.url);
const ledgerReaderArg = "--read-product-plan-evidence";

/**
 * Subprocess entry. Rotation publishes an archive before replacing the live inode. Check both sides of that swap. After
 * the swap, rows written to the replaced inode reach the new live file only when the rotation drains it, under the
 * rotation lock: the new file can already hold the child's exit while the old one still holds its `pr.opened`. A view
 * taken while that lock is held is never an answer; the parent's deadline bounds the wait.
 */
async function readProductPlanLedgerEvidence(stateDir: string, subject: LedgerSubject): Promise<LedgerRead> {
  const livePath = ledgerLivePath(stateDir);
  const liveIdentity = () => {
    const stat = statSync(livePath, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}`;
  };
  const rotationLock = `${livePath}${LEDGER_ROTATION_LOCK_SUFFIX}`;
  const rotating = () => lstatSync(rotationLock, { throwIfNoEntry: false }) !== undefined;
  const taskId = productPlanLedgerTaskId(subject.operationId);
  for (;;) {
    if (rotating()) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      continue;
    }
    const before = liveIdentity();
    const read = await readLedgerUnionRawLinesAsync(stateDir, { sinceTs: subject.requestedAt, untilTs: subject.untilTs,
      refuseIncomplete: true, keep: keepEvidenceLine(taskId) });
    if (read.unread.includes(stateDir)) return "unread";
    const after = liveIdentity();
    const archives = ledgerRotationEntries(readdirSync(stateDir), stateDir);
    if (rotating() || before !== after || archives.length !== read.archiveFiles.length ||
      archives.some((entry, index) => entry.path !== read.archiveFiles[index])) continue;
    return read.ok ? correlateLedger(subject, taskId, parseEvidenceLines(read.rawLines)) : "unread";
  }
}

function parseEvidenceLines(rawLines: readonly string[]): Array<Record<string, unknown>> {
  return rawLines.flatMap((line): Array<Record<string, unknown>> => {
    try { return [JSON.parse(line) as Record<string, unknown>]; } catch (error) { void error; return []; /* a torn line is no evidence */ }
  });
}

/**
 * What the core ledger shows for THIS operation: the gateway's `ratify.cli_started` row (bound by the operation id it
 * carries), the native `plan.start` whose complete brief and mode match the frozen command, and that run's own `pr.opened`.
 * The maintained tsx launcher can have a different PID from its inner native runtime. Its PID remains a liveness hint,
 * never the correlation key. Ambiguous native runs or a pull request outside the target are never this proposal.
 */
function correlateLedger(record: LedgerSubject, taskId: string, parsed: readonly Record<string, unknown>[]): LedgerEvidence {
  const at = (row: Record<string, unknown>) => (typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN);
  // Only rows inside the operation's window: from its request, and for a legacy refusal up to that refusal.
  const from = Date.parse(record.requestedAt);
  const until = record.untilTs === undefined ? Number.POSITIVE_INFINITY : Date.parse(record.untilTs);
  const rows = parsed.filter((row) => at(row) >= from && at(row) <= until).sort((a, b) => at(a) - at(b));
  const mine = rows.filter((row) => row.task_id === taskId);
  const started = mine.find((row) => row.step === "ratify.cli_started" && typeof row.pid === "number");
  const pid = started?.pid as number | undefined;
  const exited = mine.some((row) => row.step === "ratify.cli_exited");
  const failed = mine.some((row) => row.step === "ratify.handoff_failed");
  const candidates = started === undefined ? [] : rows.filter((row) => row.step === "plan.start" && row.lane === "plan" &&
    row.task_id === `PLAN-${record.mode}` && row.mode === record.mode && typeof row.run_id === "string" &&
    typeof row.brief === "string" && digest(row.brief) === record.briefDigest && at(row) >= Date.parse(record.requestedAt));
  const runs = new Map(candidates.map((row) => [row.run_id, row]));
  // Native starts can share a timestamp-based run id; conflicting identities are ambiguous.
  const conflictingStart = rows.some((row) => row.step === "plan.start" && typeof row.run_id === "string" && runs.has(row.run_id) &&
    (row.lane !== "plan" || row.task_id !== `PLAN-${record.mode}` || row.mode !== record.mode ||
      typeof row.brief !== "string" || digest(row.brief) !== record.briefDigest));
  if (conflictingStart) return { exited: false, failed: true };
  const run = runs.size === 1 ? [...runs.values()][0] : undefined;
  const pull = run === undefined ? undefined : rows.find((row) => row.step === "pr.opened" && row.run_id === run.run_id && typeof row.pr_url === "string");
  const url = pull?.pr_url as string | undefined;
  const own = url !== undefined && url.startsWith(`https://github.com/${record.repository.owner}/${record.repository.name}/pull/`) && /^\d+$/.test(url.slice(url.lastIndexOf("/") + 1));
  return { pid, exited: exited && runs.size < 2, failed: failed || runs.size > 1, opened: own ? url : undefined };
}

// Service instances share one actor journal. Order in-process writers before taking the real cross-process lock.
const journalChains = new Map<string, Promise<unknown>>();
async function serializedJournal<T>(path: string, work: () => Promise<T>): Promise<T> {
  const previous = journalChains.get(path) ?? Promise.resolve();
  const next = previous.then(work, work);
  const tail = next.catch(() => undefined /* the caller awaits next and receives its failure */);
  journalChains.set(path, tail);
  try { return await next; }
  finally { if (journalChains.get(path) === tail) journalChains.delete(path); }
}

class Fault extends RmdError {
  /** Why, in words, when the code alone leaves the operator nothing to act on (W1-T14723: a stale checkout says why it was not moved). */
  detail?: string;
  constructor(readonly code: ProductPlanOperationCode) { super("usage", GENERIC_EXIT_CODE, `product plan operation: ${code}`); }
}

/** W1-T14723: attach a reason in words to a plan refusal, so the refusal the operator sees can name it. */
export function withPlanRefusalDetail(error: unknown, detail: string): unknown {
  if (error instanceof Fault) error.detail = detail.slice(0, 600);
  return error;
}

/** Verify the default checkout before freezing a new command; replay never resolves or retargets it. */
export async function verifyProductPlanCheckout(checkout: string, repository: PlanRepository, targetHead: string): Promise<string> {
  try {
    const read = (args: string[]) => hostWorktreeGitAsync(checkout, args, { timeout: 20_000, maxBuffer: 64 * 1024 });
    const identity = parseOwnerRepoFromRemoteUrl(await read(["config", "--get", "remote.origin.url"]));
    if (!identity) throw new Fault("target_unreadable");
    if (identity.owner.toLowerCase() !== repository.owner.toLowerCase() || identity.repo.toLowerCase() !== repository.name.toLowerCase())
      throw new Fault("repository_conflict");
    if (realpathSync((await read(["rev-parse", "--show-toplevel"])).trim()) !== realpathSync(checkout)) throw new Fault("target_unreadable");
    if ((await read(["rev-parse", "HEAD"])).trim() !== targetHead) throw new Fault("task_stale");
    return checkout;
  } catch (error) {
    if (error instanceof Fault) throw error;
    throw Object.assign(new Fault("target_unreadable"), { cause: error });
  }
}

/** What {@link refreshProductPlanCheckout} did. `left` names why the checkout was not moved; the verify after it decides the refusal. */
export type ProductPlanCheckoutRefresh = { kind: "current" | "fast_forwarded"; reason?: never; unmovable?: never }
  | { kind: "left"; reason: string; unmovable?: true };

/**
 * W1-T14301 INVARIANT only-a-clean-behind-checkout-moves: serve moves a target checkout only by a fast-forward of a clean,
 * unborrowed default branch to the verified live head, and only for a fresh proposal (the caller runs this from the checkout
 * port, which a replay never reaches). Every git call is the hardened, awaited {@link hostWorktreeGitAsync}. The checkout must
 * name the verified repository as its origin, be its own top level, sit on the default branch with no change and no commit
 * its origin lacks, and be a strict ancestor of `targetHead`. It moves under the managed-checkout lock run-task's
 * `refreshManagedCheckout` takes ({@link acquireDrainLock} on `lockPath`), and only while no registered worktree holds a live
 * or unreadable run lock (that refresh's borrower test). Never an install, reset, force, clone or branch switch. Anything
 * else, a failed fetch included, leaves the checkout as it is, and {@link verifyProductPlanCheckout} then refuses it as before.
 */
export async function refreshProductPlanCheckout(checkout: string, repository: PlanRepository, targetHead: string,
  lockPath: string): Promise<ProductPlanCheckoutRefresh> {
  const git = async (args: string[], timeout = 20_000) => (await hostWorktreeGitAsync(checkout, args,
    { timeout, maxBuffer: 1024 * 1024, env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } })).trim();
  const left = (reason: string): ProductPlanCheckoutRefresh => ({ kind: "left", reason });
  // `merge-base A B` equals A exactly when A is an ancestor of B; a missing object or no common history throws.
  const ancestor = async (a: string, b: string) => (await git(["merge-base", a, b])) === a;
  try {
    if (!sha.test(targetHead)) return left("the live head is not a commit id");
    const before = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
    if (before === targetHead) return { kind: "current" };
    const identity = parseOwnerRepoFromRemoteUrl(await git(["config", "--get", "remote.origin.url"]));
    if (!identity || identity.owner.toLowerCase() !== repository.owner.toLowerCase() || identity.repo.toLowerCase() !== repository.name.toLowerCase())
      return left("its origin is not the verified repository");
    if (realpathSync(await git(["rev-parse", "--show-toplevel"])) !== realpathSync(checkout)) return left("it is not its own top level");
    const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branch !== repository.defaultBranch) return left(`it is on ${branch}, not ${repository.defaultBranch}`);
    if (await git(["status", "--porcelain", "--untracked-files=all"])) return left("it is dirty");
    const published = await git(["for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${branch}`]);
    if (published && !(await ancestor(before, published))) return left(`it has commits origin/${branch} lacks`);
    let lock: { release(): void };
    try { lock = acquireDrainLock(lockPath); }
    catch (error) {
      // A held lock is a peer moving this tree: the checkout is left, the result carries the holder, the verify refuses it.
      return left(`another dispatch holds ${lockPath} (${String((error as Error)?.message ?? error)})`);
    }
    try {
      const self = realpathSync(checkout);
      const borrower = parseRegisteredWorktrees(await git(["worktree", "list", "--porcelain"])).find(({ path }) => {
        if (existsSync(path) && realpathSync(path) === self) return false;
        const held = readRunLock(path);
        return held.kind === "corrupt" || (held.kind === "live" && defaultIsPidAlive(held.info.pid));
      });
      if (borrower) return { kind: "left", reason: `a live worker borrows it (${borrower.path})`, unmovable: true };
      try { await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `refs/heads/${branch}`], 120_000); }
      catch (error) {
        // A failed fetch moves nothing: the result carries git's message, and the verify after it refuses the stale tree.
        // W1-T14724: serve mounts an instance daemon's repos read-only, so this is its steady state, not an accident.
        return { kind: "left", reason: `could not fetch origin (${String((error as Error)?.message ?? error).slice(0, 512)})`, unmovable: true };
      }
      // Re-read under the lock: only the tree this call checked moves, and only forward onto the live head.
      if (await git(["rev-parse", "--verify", "HEAD^{commit}"]) !== before || await git(["status", "--porcelain", "--untracked-files=all"]))
        return left("it changed while it was fetched");
      if (!(await ancestor(before, targetHead))) return left("it has diverged from the live head");
      await git(["merge", "--ff-only", "--quiet", targetHead], 120_000);
      return { kind: "fast_forwarded" };
    } finally { lock.release(); }
  } catch (error) {
    // Unreadable is no refusal of its own: the checkout is left, the result names why, and the verify after it refuses.
    return left(`it is unreadable (${String((error as Error)?.message ?? error).slice(0, 512)})`);
  }
}
/**
 * W1-T14724 INVARIANT steer-never-waits-on-a-build: when a live build borrows the daemon's working checkout and it is
 * behind, a product re-plan runs in a checkout core keeps for product plans only, at
 * `<root>/product-plan-checkouts/<owner>/<name>`. No build worktree is ever registered on it, so a running build
 * never makes a steer stale. On first use it is cloned from the origin the daemon's working checkout names (so
 * a private repository keeps the same transport), into a temporary sibling that is renamed into place only once
 * complete. An origin that cannot be read or cloned leaves no checkout, and the verify after it refuses as before.
 * The refresh and verify that follow are {@link refreshProductPlanCheckout} and {@link verifyProductPlanCheckout},
 * unchanged.
 */
export async function ensureProductPlanCheckout(root: string, working: string, repository: PlanRepository): Promise<string> {
  const checkout = join(root, "product-plan-checkouts", repository.owner, repository.name);
  if (existsSync(checkout)) return checkout;
  let origin: string;
  try { origin = (await hostWorktreeGitAsync(working, ["config", "--get", "remote.origin.url"], { timeout: 20_000, maxBuffer: 64 * 1024 })).trim(); }
  catch { return checkout; /* no readable working checkout: nothing is cloned, and the verify refuses the missing tree */ }
  const identity = parseOwnerRepoFromRemoteUrl(origin);
  if (!identity || identity.owner.toLowerCase() !== repository.owner.toLowerCase() || identity.repo.toLowerCase() !== repository.name.toLowerCase())
    return checkout;
  await mkdir(dirname(checkout), { recursive: true });
  const staging = `${checkout}.clone-${process.pid}-${randomUUID()}`;
  try {
    await promisify(execFile)("git", ["clone", "--quiet", "--no-tags", "--branch", repository.defaultBranch, "--", origin, staging],
      { timeout: 600_000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    await rename(staging, checkout);
  } catch {
    // A failed or raced clone leaves no partial tree: the staging copy goes, and whatever holds the path now is verified.
    await rm(staging, { recursive: true, force: true });
  }
  return checkout;
}

const runnerConfigRefusal = {
  invalid: "runner_config_invalid", unreadable: "target_unreadable",
} as const satisfies Record<Exclude<TargetRunnerConfig["state"], "present" | "absent">, ProductPlanOperationCode>;
const errno = (error: unknown, code: string) => (error as NodeJS.ErrnoException | undefined)?.code === code;
const processAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) {
    // Signal 0 only probes: EPERM means the process exists under another user; any other failure means it is gone.
    return errno(error, "EPERM");
  }
};

/**
 * Turns a saved, verified product brief into ONE native `rmd plan` run against the managed target checkout, through the
 * maintained gateway port and never a launcher of its own. The operation is journaled (private, fsynced) BEFORE the hand-off;
 * later requests read the same record and its correlated evidence, which the journal keeps once final.
 */
export class ProductPlanOperationService {
  private readonly store: ProductIntentStore;
  private readonly clock: Clock;
  private readonly sync: (fd: number) => void;
  private readonly flying = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ProductPlanOperationOptions) {
    this.store = options.store ?? new ProductIntentStore({ root: options.root });
    this.clock = options.clock ?? systemClock;
    this.sync = options.sync ?? fsyncSync;
  }

  /** `nextTasks` marks a drained queue's request: always `create`, led by that text unless a steer note is unanswered. `answered` names the operator's
   * answers in it: a plan run that only asked moves neither the brief nor the head, so without it the answer would replay that finished run (W1-T18768). */
  execute(actor: string, command: unknown, nextTasks?: string, answered?: string): Promise<ProductPlanOperationResult> {
    const run = this.enqueue(() => this.run(actor, command, nextTasks, answered));
    return run;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work);
    this.chain = run.then(() => undefined, () => undefined /* the caller awaits `run`; the tail only orders the chain */);
    return run;
  }

  private async run(actor: string, command: unknown, nextTasks?: string, answered?: string): Promise<ProductPlanOperationResult> {
    try {
      if (typeof actor !== "string" || !actor.trim() || actor.length > 512) throw new Fault("invalid_identity");
      const parsed = productPlanProposalSchema.safeParse(command);
      if (!parsed.success) throw new Fault("invalid_input");
      // An unbound product cannot have a plan operation: refuse before creating its journal lock directory.
      // The locked path reads the product again, so this early read never replaces the live mutation checks.
      if (!this.readProduct(actor, parsed.data.productId).repository) throw new Fault("repository_missing");
      return { ok: true, value: await this.mutate(this.paths(actor), () => this.propose(actor, parsed.data, nextTasks, answered)) };
    } catch (error) {
      if (error instanceof Fault) return { ok: false, code: error.code, ...(error.detail ? { detail: error.detail } : {}) };
      return { ok: false, code: error instanceof InflightLockError ? "busy" : "unavailable" };
    }
  }

  private mutate<T>(paths: Paths, work: () => Promise<T>): Promise<T> {
    return serializedJournal(paths.state, async () => {
      this.ensureDirectory(paths);
      const handle = acquireInflightLock(join(paths.directory, "locks"), paths.ownerKey, { run_id: `product-plan-${randomUUID()}` });
      try { return await work(); }
      finally { handle.release(); }
    });
  }

  private readProduct(actor: string, id: string): StoredProduct {
    const read = this.store.read(actor, id);
    if (!read.ok) throw new Fault(read.code);
    return read.value;
  }

  private async propose(actor: string, input: ProductPlanProposal, nextTasks?: string, answered?: string): Promise<{ observation: ProductPlanObservation; replayed: boolean }> {
    const paths = this.paths(actor);
    let journal = this.readJournal(paths);
    const requestKey = digest(input.requestId);
    const payloadDigest = digest(input);
    const known = journal.requests[requestKey];
    if (known && known.payloadDigest !== payloadDigest) throw new Fault("idempotency_conflict");
    let product = this.readProduct(actor, input.productId);
    const repository = product.repository;
    let record = known ? journal.operations[known.operationId] : undefined;
    if (known && !record) throw new Fault("corrupt");
    let replayed = known !== undefined;
    let head: string | undefined;
    let selectedEvidence: EvidenceRead | undefined;
    if (!record) {
      // A fresh request: everything the operation will freeze is verified against the live target first.
      if (!repository) throw new Fault("repository_missing");
      if (!product.brief.resourceEnvelope) throw new Fault("envelope_missing");
      if (product.revision !== input.expectedRevision || product.objectiveRevision !== input.expectedObjectiveRevision) throw new Fault("stale_revision");
      if (this.options.gateway === undefined || typeof this.options.gateway.productPlan !== "function") throw new Fault("handoff_unavailable");
      const subject: PlanRepository = { id: repository.id, owner: repository.owner, name: repository.name, defaultBranch: repository.defaultBranch };
      const live = await this.options.provider.read(repository.owner, repository.name);
      if (live.state === "unreadable") throw new Fault("provider_unreadable");
      if (live.state === "absent") throw new Fault("repository_not_found");
      if (live.repository.id !== repository.id || live.repository.owner.toLowerCase() !== repository.owner.toLowerCase() ||
        live.repository.name.toLowerCase() !== repository.name.toLowerCase() || live.repository.defaultBranch !== repository.defaultBranch) throw new Fault("repository_conflict");
      const inspected = await this.options.target.inspect(subject);
      if (inspected.enrolled === undefined || inspected.head === undefined || inspected.readmeOnly === undefined) throw new Fault("target_unreadable");
      if (!inspected.enrolled) throw new Fault("target_not_enrolled");
      if (!this.options.target.runnerRegistered(subject)) throw new Fault("runner_missing");
      if (!this.options.bootstrapConfirmed(product, inspected)) throw new Fault("bootstrap_unverified");
      head = inspected.head;
      const briefDigest = digest(productCasePlanText(product.brief));
      const operationId = digest(`${product.id}\n${product.objectiveRevision}\n${briefDigest}\n${head}${nextTasks === undefined ? "" : "\nnext-tasks"}${answered === undefined ? "" : `\nanswers:${answered}`}`);
      const sameBrief = Object.values(journal.operations).filter((entry) => entry.productId === product.id &&
        entry.objectiveRevision === product.objectiveRevision && entry.briefDigest === briefDigest);
      // The same product, objective and brief never gets a second plan while one is in flight or its fate is unknown.
      // A refused operation is resolved: once the target head moves, a fresh request plans again at the new head.
      let reusable = journal.operations[operationId];
      for (const entry of reusable ? [] : sameBrief) {
        const seen = await this.readEvidence(paths, entry);
        const state = this.observeWith(entry, product, head, seen).state;
        if (state === "stale-target" ? this.observeWith(entry, product, undefined, seen).state !== "refused" : state === "pending" || state === "unknown") {
          reusable = entry;
          selectedEvidence = seen;
          break;
        }
      }
      if (reusable) {
        record = reusable;
        replayed = true;
        this.bind(paths, journal, requestKey, { operationId: reusable.operationId, payloadDigest });
      } else {
        if (Object.keys(journal.operations).length >= PRODUCT_PLAN_OPERATION_LIMITS.operations) throw new Fault("capacity");
        const checkout = await this.options.checkout(subject, head);
        if (checkout === undefined || !isAbsolute(checkout)) throw new Fault("target_unreadable");
        // A target whose own runner configuration is broken can only fail its native plan: refuse before anything is frozen.
        // A target that commits none plans on this install's table (loadMountsWithFallback), so absence is not a refusal.
        const config = this.options.runnerConfig === undefined ? await readTargetRunnerConfig(checkout, head)
          : await this.options.runnerConfig(checkout, head);
        if (config.state !== "present" && config.state !== "absent") throw new Fault(runnerConfigRefusal[config.state]);
        const mode = nextTasks !== undefined ? "create" : productPlanModeFor(product, await this.planMode(subject, head) === "clarify");
        const planEvidenceId = `pplan-${operationId.slice(0, 24)}`;
        const brief = this.briefArgument(product, planEvidenceId, operationId, head, nextTasks);
        if (Buffer.byteLength(brief) > PRODUCT_PLAN_OPERATION_LIMITS.briefBytes) throw new Fault("invalid_input");
        record = { operationId, productId: product.id, revision: product.revision, objectiveRevision: product.objectiveRevision, briefDigest,
          repository: { id: subject.id, owner: subject.owner, name: subject.name }, targetHead: head, mode, planEvidenceId,
          command: { verb: "plan", mode, repoRoot: checkout, briefBytes: Buffer.byteLength(brief), briefDigest: digest(brief) }, requestedAt: this.clock.iso() };
        // The durable record exists BEFORE the hand-off: a crash after this line replays it and never plans twice.
        journal = { ...journal, operations: { ...journal.operations, [operationId]: record }, requests: { ...journal.requests, [requestKey]: { operationId, payloadDigest } } };
        this.commit(paths, journal);
        product = this.append(actor, product, { id: `pplan-op:${operationId.slice(0, 32)}`, outcome: "queued", repository: record.repository });
        this.handOff(paths, record, brief);
      }
    } else {
      try { this.syncDirectory(paths.directory); } catch (error) { void error; throw new Fault("outcome_unknown"); }
    }
    // A reload may follow a lost response or a restart: the live head is read only to tell a stale target, never to retry.
    if (head === undefined && repository) {
      try {
        head = (await this.options.target.inspect({ id: repository.id, owner: repository.owner, name: repository.name, defaultBranch: repository.defaultBranch })).head;
      } catch (error) {
        // An unreadable head tells nothing: the state is then read without it, never as "stale".
        void error; head = undefined;
      }
    }
    const seen = selectedEvidence ?? await this.readEvidence(paths, record);
    // The evidence read yields (up to its bound): an objective edit may commit meanwhile, so settle against the revision read AFTER it.
    product = this.readProduct(actor, input.productId);
    const sliceNote = await this.proposalSliceNote(product, this.observeWith(record, product, head, seen));
    // That review yields too, so the product is read again before it is settled.
    product = this.readProduct(actor, input.productId);
    const observation = this.observeWith(record, product, head, seen);
    product = this.settle(actor, product, observation, sliceNote);
    // Observation only: whatever the report does, the operation, its state and its journal are already decided above.
    return { observation: { ...observation, requirementCoverage: await this.coverage(record, product, observation) }, replayed };
  }

  /**
   * The structural coverage report for this operation. The frozen record holds only a brief digest, so the source is read ONLY
   * from the current product brief and ONLY when it still matches that digest; otherwise it is source-unavailable and today's
   * brief is never substituted. A mapping is read from the exact proposal head, and any failure leaves entries unavailable.
   */
  private async coverage(record: Record_, product: StoredProduct, observation: ProductPlanObservation): Promise<ProductPlanRequirementCoverage> {
    const binding = { operationId: record.operationId, briefDigest: record.briefDigest, objectiveRevision: record.objectiveRevision, targetHead: record.targetHead };
    const exact = product.objectiveRevision === record.objectiveRevision && digest(productCasePlanText(product.brief)) === record.briefDigest;
    const items = exact ? productPlanCoverageInventory(product.brief) : [];
    const invDigest = exact ? inventoryDigest(items) : undefined;
    let mapping: ProductPlanRequirementCoverage["mapping"];
    let entries: ProductPlanCoverageEntry[] = [];
    if (!exact) mapping = { state: "mapping-unavailable", reason: "brief-unavailable" };
    else {
      let read: { mapping: ProductPlanRequirementCoverage["mapping"]; entries: ProductPlanCoverageEntry[] };
      try { read = await this.coverageMapping(record, observation, items, invDigest!); }
      catch (error) {
        // A report that cannot be read is an explicit unavailable state, never a coverage claim and never an operation failure.
        void error;
        read = { mapping: { state: "mapping-unavailable", reason: "transport-unreadable" }, entries: items.map((entry) => ({ pointer: entry.pointer, state: "coverage-unavailable" as const })) };
      }
      ({ mapping, entries } = read);
    }
    const counts = { linked: 0, unmapped: 0, deferred: 0, unresolved: 0 };
    for (const entry of entries) {
      if (entry.state === "linked") counts.linked += 1;
      else if (entry.state === "unmapped") counts.unmapped += 1;
      else if (entry.state === "deferred") counts.deferred += 1;
      else counts.unresolved += 1;
    }
    return { version: PRODUCT_PLAN_COVERAGE_VERSION, basis: "structural-unreviewed",
      reportId: digest({ binding, inventory: invDigest ?? null, mapping, entries }), binding,
      source: { state: exact ? "available" : "source-unavailable" },
      inventory: { state: exact ? "available" : "inventory-unavailable", exhaustive: false, ...(invDigest ? { digest: invDigest } : {}), itemCount: items.length, items },
      mapping, entries, counts };
  }

  private async coverageMapping(record: Record_, observation: ProductPlanObservation, items: ProductPlanCoverageItem[], invDigest: string):
    Promise<{ mapping: ProductPlanRequirementCoverage["mapping"]; entries: ProductPlanCoverageEntry[] }> {
    const refuse = (reason: ProductPlanCoverageMappingReason, extra: { head?: string } = {}) => ({
      mapping: { state: "mapping-unavailable" as const, reason, ...extra },
      entries: items.map((entry) => ({ pointer: entry.pointer, state: "coverage-unavailable" as const })) });
    const match = observation.proposal === undefined ? null : /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)$/.exec(observation.proposal);
    if (observation.state !== "proposed" || !match) return refuse("no-proposal");
    const text = this.options.text ?? ghTextAsync;
    const slug = `repos/${record.repository.owner}/${record.repository.name}`;
    const api = (path: string, raw: boolean, maxBuffer: number) => text(["api", path, ...(raw ? ["-H", "Accept: application/vnd.github.raw+json"] : [])], { maxBuffer, timeout: 20_000 });
    const pull = z.object({ number: revision, base: z.object({ repo: z.object({ id: revision }) }), head: z.object({ sha: z.string().regex(sha) }) })
      .parse(JSON.parse(await api(`${slug}/pulls/${match[1]}`, false, 1024 * 1024)));
    if (pull.number !== Number(match[1]) || pull.base.repo.id !== record.repository.id) return refuse("snapshot-unresolved");
    const head = pull.head.sha;
    let body: string;
    try { body = await api(`${slug}/contents/${productPlanCoveragePath(record.planEvidenceId)}?ref=${head}`, true, PRODUCT_PLAN_COVERAGE_LIMITS.mapBytes); }
    catch (error) {
      // Only an ABSENT report is "no report"; an unreadable one is a different, retryable state.
      if (/404|not found/i.test(String((error as Error)?.message ?? error))) return refuse("report-absent", { head });
      throw error;
    }
    if (Buffer.byteLength(body) > PRODUCT_PLAN_COVERAGE_LIMITS.mapBytes) return refuse("report-invalid", { head });
    let parsed: z.infer<typeof coverageMapSchema>;
    try { parsed = coverageMapSchema.parse(JSON.parse(body)); }
    catch (error) { void error; /* malformed untrusted report text: explicit invalid state */ return refuse("report-invalid", { head }); }
    if (parsed.operationId !== record.operationId || parsed.briefDigest !== record.briefDigest || parsed.objectiveRevision !== record.objectiveRevision ||
      parsed.targetHead !== record.targetHead || parsed.inventoryDigest !== invDigest) return refuse("report-incompatible", { head });
    const pointers = new Set(items.map((entry) => entry.pointer));
    const seen = new Set<string>();
    for (const entry of parsed.entries) {
      const complete = entry.status === "linked" ? entry.taskId !== undefined && entry.proof !== undefined : entry.rationale !== undefined;
      if (!pointers.has(entry.source) || seen.has(entry.source) || !complete) return refuse("report-invalid", { head });
      seen.add(entry.source);
    }
    // The candidate task/proof snapshot: only tasks the report names, read from the same exact head, shard by shard.
    const taskIds = [...new Set(parsed.entries.flatMap((entry) => entry.taskId === undefined ? [] : [entry.taskId]))].sort();
    if (taskIds.length > PRODUCT_PLAN_COVERAGE_LIMITS.tasks) return refuse("report-invalid", { head });
    const proofs = new Map<string, string[] | null>();
    if (taskIds.length > 0) {
      const names = z.array(z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+$/) })).parse(JSON.parse(await api(`${slug}/contents/${shardDirectory}?ref=${head}`, false, 1024 * 1024)));
      for (const taskId of taskIds) {
        const shard = names.find((entry) => entry.name.startsWith(`${taskId}-`) && entry.name.endsWith(".yaml"));
        if (!shard) { proofs.set(taskId, null); continue; }
        const raw = await api(`${slug}/contents/${shardDirectory}/${shard.name}?ref=${head}`, true, PRODUCT_PLAN_COVERAGE_LIMITS.shardBytes);
        const tasks = z.array(z.object({ id: z.string(), acceptance: z.array(z.object({ proof: z.string().optional() }).passthrough()).optional() }).passthrough()).parse(parseYaml(raw));
        const task = tasks.find((entry) => entry.id === taskId);
        proofs.set(taskId, task === undefined ? null : (task.acceptance ?? []).flatMap((entry) => entry.proof === undefined ? [] : [entry.proof]));
      }
    }
    const bySource = new Map(parsed.entries.map((entry) => [entry.source, entry]));
    const entries = items.map((item): ProductPlanCoverageEntry => {
      const entry = bySource.get(item.pointer);
      if (entry === undefined) return { pointer: item.pointer, state: "unmapped" };
      if (entry.status === "deferred") return { pointer: item.pointer, state: "deferred", rationale: entry.rationale! };
      const known = proofs.get(entry.taskId!);
      return { pointer: item.pointer, state: known?.includes(entry.proof!) ? "linked" : "reference-unresolved", taskId: entry.taskId!, proof: entry.proof! };
    });
    return { mapping: { state: "available", head, snapshotDigest: digest([...proofs.entries()]), reportDigest: digest(body) }, entries };
  }

  /**
   * W1-T14599: the same core-slice review, read once when the open proposal is first settled, so its reason is on the
   * product while the plan can still be redrafted. An unreadable proposal says so; the record step asks again.
   */
  private async proposalSliceNote(product: StoredProduct, observation: ProductPlanObservation): Promise<string | undefined> {
    const number = /\/pull\/(\d+)$/.exec(observation.proposal ?? "")?.[1];
    const settled = `pplan-op:${observation.operationId.slice(0, 32)}:proposed`;
    if (observation.state !== "proposed" || number === undefined || product.stageEvidence.some((item) => item.id === settled)) return undefined;
    const text = this.options.text ?? ghTextAsync;
    const slug = `repos/${observation.repository.owner}/${observation.repository.name}`;
    const api = (path: string, raw = false) => text(["api", path, ...(raw ? ["-H", "Accept: application/vnd.github.raw+json"] : [])], { maxBuffer: 1024 * 1024, timeout: 20_000 });
    try {
      const pull = z.object({ head: z.object({ sha: z.string().regex(sha) }) }).parse(JSON.parse(await api(`${slug}/pulls/${number}`)));
      const files = planFilesSchema.parse(JSON.parse(await api(`${slug}/pulls/${number}/files?per_page=100`)));
      const reason = await coreSliceRefusal(files, (path) => api(`${slug}/contents/${path}?ref=${pull.head.sha}`, true));
      return reason === undefined ? undefined : `Plan refused: ${reason}`;
    } catch (error) {
      // Not "the plan passed": the product says the review did not run.
      void error; return "Core slice not checked: the plan proposal was unreadable";
    }
  }

  private bind(paths: Paths, journal: Journal, requestKey: string, entry: { operationId: string; payloadDigest: string }): Journal {
    const next = { ...journal, requests: { ...journal.requests, [requestKey]: entry } };
    this.commit(paths, next);
    return next;
  }

  private briefArgument(product: StoredProduct, planEvidenceId: string, operationId: string, targetHead: string, nextTasks = ""): string {
    const envelope = product.brief.resourceEnvelope!;
    // Keep operator prose inside its list item, so only harness-authored brief and origin headings start at column one.
    const listItem = (text: string) => `- ${text.replaceAll("\n", "\n  ")}`;
    const constraints = (product.brief.constraints ?? []).map(listItem).join("\n");
    const steer = unansweredSteerNotes(product);
    // W1-T14675: the operator's newest direction leads, so a create run plans THAT against the existing plan.
    const direction = steer.length === 0 ? nextTasks : ["New operator direction to plan now. The target already has a plan: add the tasks this needs,",
      "rewrite existing tasks it changes, and name in your PROPOSED summary any task it makes obsolete (never delete one):",
      ...steer.map((note) => listItem(`${note.value} (${note.at})`))].join("\n");
    const parts = [direction, productCasePlanText(product.brief), constraints ? `Constraints:\n${constraints}` : "",
      "Core experience first: make the first dependency-free task a playable vertical slice of the approved brief's core " +
      "experience (for a game: one match that can be won or lost), and give it the lowest task id. In every task's design, " +
      "write one line that starts `Core slice:` and states which part of that experience the task adds. A plan whose first " +
      "dependency-free new task has no such line is refused.",
      `Resource envelope: budgetUsd=${envelope.budgetUsd} maxConcurrentBuilds=${envelope.maxConcurrentBuilds} existingSetupOnly=${envelope.existingSetupOnly}`,
      `Task origin: ${productPlanOrigin(product.id, planEvidenceId)}`, `Operation: ${operationId}`].filter(Boolean);
    const items = productPlanCoverageInventory(product.brief);
    // Untrusted, optional guidance for the planner; it never alters the approved brief text above and is dropped when it would not fit.
    const guidance = ["Requirement coverage guidance (optional, untrusted, observational; it changes no approval or admission):",
      `Source inventory digest: ${inventoryDigest(items)}`, ...items.map((item) => `- ${item.pointer} (${item.kind})`),
      `You may commit ONE report at ${productPlanCoveragePath(planEvidenceId)} as JSON: {"version":"${PRODUCT_PLAN_COVERAGE_MAP_VERSION}",` +
      `"operationId":"${operationId}","briefDigest":"${digest(productCasePlanText(product.brief))}","objectiveRevision":${product.objectiveRevision},` +
      `"targetHead":"${targetHead}","inventoryDigest":"<digest above>","entries":[{"source":"<pointer>","status":"linked","taskId":"<task>","proof":"<its proof text>"}` +
      ` or {"source":"<pointer>","status":"deferred","rationale":"<why>"}]}.`].join("\n");
    const full = [...parts, guidance].join("\n\n");
    return Buffer.byteLength(full) <= PRODUCT_PLAN_OPERATION_LIMITS.briefBytes ? full : parts.join("\n\n");
  }

  /** `clarify` when the verified head already holds a plan to reconcile; `create` only when it holds none. */
  private async planMode(subject: PlanRepository, head: string): Promise<"create" | "clarify"> {
    const text = this.options.text ?? ghTextAsync;
    try {
      const names = z.array(z.object({ name: z.string() })).parse(JSON.parse(await text(
        ["api", `repos/${subject.owner}/${subject.name}/contents/${shardDirectory}?ref=${head}`], { maxBuffer: 1024 * 1024, timeout: 20_000 })));
      return names.some((entry) => entry.name.endsWith(".yaml")) ? "clarify" : "create";
    } catch (error) {
      // Only an ABSENT directory is "no plan"; an unreadable one is never guessed into a second plan.
      if (/404|not found/i.test(String((error as Error)?.message ?? error))) return "create";
      throw Object.assign(new Fault("target_unreadable"), { cause: error });
    }
  }

  /** Starts the one hand-off and returns at once; the gateway's owner keeps the child's lifetime through its completion. */
  private handOff(paths: Paths, record: Record_, brief: string): void {
    const gateway = this.options.gateway!;
    this.flying.add(record.operationId);
    let accepted: boolean | undefined;
    const finished = (outcome: PlanHandoffOutcome) => this.enqueue(async () => {
      // Completion is known in memory even if another writer prevents persisting its outcome.
      // With no durable result or ledger row, observeWith() must report unknown instead of pending.
      this.flying.delete(record.operationId);
      await this.mutate(paths, async () => {
        const journal = this.readJournal(paths);
        const stored = journal.operations[record.operationId];
        if (!stored) return;
        // The gateway reports a nonzero child exit as refused too. Keep it eligible for proposal recovery.
        const handoff = { outcome: outcome === "refused" && accepted ? "exited" as const : outcome, at: this.clock.iso(),
          ...(outcome === "refused" && accepted === false ? { beforeLaunch: true as const } : {}) };
        this.commit(paths, { ...journal, operations: { ...journal.operations, [record.operationId]: { ...stored, handoff } } });
      });
    }).catch((error: unknown) => { void error; /* the journal keeps its last durable state; the ledger rows still say what ran */ });
    let started: Promise<{ outcome: PlanHandoffOutcome }>;
    try { started = gateway.productPlan!({ operationId: record.operationId, mode: record.mode, brief, repoRoot: record.command.repoRoot }); }
    catch (error) {
      // A gateway that throws before returning a promise has handed nothing off; the outcome is recorded unknown, never retried.
      void error; started = Promise.resolve({ outcome: "unknown" as const });
    }
    accepted = gateway.inFlight?.(productPlanLedgerTaskId(record.operationId));
    void started.then((result) => finished(result.outcome), () => finished("unknown"));
  }

  private inFlight(operationId: string): boolean {
    return this.flying.has(operationId) || this.options.gateway?.inFlight?.(productPlanLedgerTaskId(operationId)) === true;
  }

  /** The observation for evidence already read; every caller reads the ledger once, off the request loop. */
  private observeWith(record: Record_, product: StoredProduct, liveHead: string | undefined, seen: EvidenceRead): ProductPlanObservation {
    let state: ProductPlanState = "unknown";
    const proposal = typeof seen === "string" ? undefined : seen.opened;
    if (typeof seen !== "string") {
      if (proposal !== undefined) state = "proposed";
      else if (seen.exited) state = "refused";
      else if (seen.failed) state = "unknown";
      else if (seen.settled) state = "refused";
      else if (seen.pid !== undefined) state = (this.options.isAlive ?? processAlive)(seen.pid) ? "pending" : "unknown";
      else if (this.inFlight(record.operationId)) state = "pending";
      else if (record.handoff?.outcome === "refused") state = "refused";
    }
    if (seen !== "expired") {
      // A late proposal is historical evidence for its frozen brief, never for a newer objective.
      if (product.objectiveRevision !== record.objectiveRevision || digest(productCasePlanText(product.brief)) !== record.briefDigest) state = "changed-brief";
      // An opened plan can itself advance the target when merged; do not relabel that normal completion as stale.
      else if (state !== "proposed" && liveHead !== undefined && liveHead !== record.targetHead) state = "stale-target";
    }
    return { operationId: record.operationId, state, mode: record.mode, planEvidenceId: record.planEvidenceId, repository: record.repository,
      targetHead: record.targetHead, revision: record.revision, objectiveRevision: record.objectiveRevision, briefDigest: record.briefDigest,
      requestedAt: record.requestedAt, ...(proposal !== undefined ? { proposal } : {}) };
  }

  /**
   * Final evidence is read once and kept beside the journal, never read again. The bound covers the WHOLE lookup, from
   * its first filesystem call: the kept file is opened asynchronously under the same timer as the ledger read, and an
   * answer that arrives past the deadline is "expired" whatever it holds. Evidence is answered as final only once it is
   * durably kept: a failed write refuses the request instead of answering from memory a restart would not have.
   */
  private async readEvidence(paths: Paths, record: Record_): Promise<EvidenceRead> {
    const handoff = this.inFlight(record.operationId) ? undefined : record.handoff;
    if (handoff?.outcome === "refused" && handoff.beforeLaunch) {
      return { exited: false, failed: false };
    }
    // The gateway saves these outcomes after a refused hand-off or a nonzero child exit.
    const untilTs = handoff?.outcome === "refused" || handoff?.outcome === "exited" ? handoff.at : undefined;
    const bound = this.options.ledgerReadBoundMs ?? PRODUCT_PLAN_LEDGER_READ_BOUND_MS;
    const deadline = performance.now() + bound;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineReached = false;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => { deadlineReached = true; resolve("expired"); }, bound);
    });
    const pastDeadline = () => deadlineReached || performance.now() >= deadline;
    try {
      const kept = await Promise.race([this.readKept(paths, record.operationId), expired]);
      if (kept === "expired" || pastDeadline()) return "expired";
      if (kept) return kept;
      const seen = await this.ledger(record, untilTs, expired, pastDeadline);
      if (pastDeadline()) return "expired";
      if (typeof seen === "string") return seen;
      // W1-T13875: a journaled nonzero exit is final even when the gateway could not append its ratify.cli_exited row.
      const { opened, failed } = seen;
      const exited = seen.exited || (!failed && handoff?.outcome === "exited");
      const final = opened !== undefined || exited || failed ? { exited, failed, ...(opened !== undefined ? { opened } : {}) }
        : handoff?.outcome === "refused" ? { exited: false, failed: false, settled: true as const } : undefined;
      if (final === undefined) return seen;
      const saved = await Promise.race([this.publishKept(paths, record.operationId, final, pastDeadline), expired]);
      return pastDeadline() ? "expired" : saved;
    } catch (error) {
      // A failure that lands past the deadline, even before the timer's callback has run, is past the bound: unknown.
      if (pastDeadline()) return "expired";
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private evidenceDirectory(paths: Paths, operationId: string): string {
    return join(paths.directory, `${paths.ownerKey}.${operationId}.evidence`);
  }

  private async readKept(paths: Paths, operationId: string): Promise<LedgerEvidence | undefined> {
    const directory = this.evidenceDirectory(paths, operationId);
    const info = await lstat(directory).catch((error: unknown) => {
      if (errno(error, "ENOENT")) return undefined;
      throw error;
    });
    if (!info) return (await this.readEvidenceFile(paths, paths.kept))?.evidence[operationId];
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Fault("unavailable");
    const kept = (await this.readEvidenceFile(paths, join(directory, "evidence.json")))?.evidence[operationId];
    if (!kept) throw new Fault("corrupt");
    // A reader can find an entry after its rename and before its publisher syncs the parent.
    await this.syncEvidenceDirectory(paths.directory);
    return kept;
  }

  private async readEvidenceFile(paths: Paths, file: string): Promise<Kept | undefined> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (errno(error, "ENOENT")) return undefined;
      // An unreadable kept file is never "nothing kept": reading the ledger again, then rewriting it, would drop it.
      throw Object.assign(new Fault("unavailable"), { cause: error });
    }
    try {
      const info = await handle.stat();
      const limit = PRODUCT_PLAN_OPERATION_LIMITS.evidenceBytes;
      if (!info.isFile() || info.nlink > 1 || (info.mode & 0o077) !== 0 || info.size > limit) throw new Fault("unavailable");
      const buffer = Buffer.alloc(info.size);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size !== info.size) throw new Fault("corrupt");
      let raw: unknown;
      try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)); }
      catch (error) { void error; throw new Fault("corrupt"); }
      const parsed = keptSchema.safeParse(raw);
      if (!parsed.success || parsed.data.ownerKey !== paths.ownerKey) throw new Fault("corrupt");
      return parsed.data;
    } finally {
      await handle.close();
    }
  }

  private async syncEvidenceDirectory(path: string): Promise<void> {
    const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await directory.sync(); } finally { await directory.close(); }
  }

  /** Rename a nonempty directory so even a delayed publisher cannot replace an existing result for this operation. */
  private async publishKept(paths: Paths, operationId: string, final: LedgerEvidence, pastDeadline: () => boolean):
    Promise<LedgerEvidence | "expired"> {
    const body = JSON.stringify({ version: PRODUCT_PLAN_OPERATION_VERSION, ownerKey: paths.ownerKey, evidence: { [operationId]: final } });
    if (Buffer.byteLength(body) > PRODUCT_PLAN_OPERATION_LIMITS.evidenceBytes) throw new Fault("capacity");
    const temporary = join(paths.directory, `.${paths.ownerKey}.${randomUUID()}.pending`);
    let staged = false;
    let renamed = false;
    try {
      await mkdir(temporary, { mode: 0o700 });
      staged = true;
      const handle = await open(join(temporary, "evidence.json"), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { await handle.chmod(0o600); await handle.writeFile(body, "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await this.syncEvidenceDirectory(temporary);
      if (pastDeadline()) return "expired";
      await rename(temporary, this.evidenceDirectory(paths, operationId));
      renamed = true;
      await this.syncEvidenceDirectory(paths.directory);
      return final;
    } catch (error) {
      if (errno(error, "EEXIST") || errno(error, "ENOTEMPTY")) {
        if (pastDeadline()) return "expired";
        const winner = await this.readKept(paths, operationId);
        if (winner) return winner;
      }
      throw Object.assign(new Fault(renamed ? "outcome_unknown" : "unavailable"), { cause: error });
    } finally {
      if (staged && !renamed) {
        try { await rm(temporary, { recursive: true }); } catch (error) { void error; /* a private stage can be reaped later */ }
      }
    }
  }

  private async ledger(record: Record_, untilTs: string | undefined, expired: Promise<"expired">, pastDeadline: () => boolean): Promise<EvidenceRead> {
    const none = { exited: false, failed: false };
    const ledgerPath = this.options.ledgerPath;
    if (ledgerPath === undefined) return none;
    const taskId = productPlanLedgerTaskId(record.operationId);
    const controller = new AbortController();
    try {
      const { operationId, mode, repository, requestedAt } = record;
      const subject: LedgerSubject = { operationId, mode, repository, requestedAt, briefDigest: record.command.briefDigest, untilTs };
      const stateDir = dirname(ledgerPath);
      return await Promise.race([
        expired,
        this.options.readLedgerLines
          ? this.options.readLedgerLines(stateDir, { sinceTs: requestedAt, ...(untilTs !== undefined ? { untilMs: Date.parse(untilTs) } : {}), refuseIncomplete: true,
            keep: keepEvidenceLine(taskId) })
            .then((read): LedgerRead => read.ok && !pastDeadline() ? correlateLedger(subject, taskId, parseEvidenceLines(read.rawLines)) : "unread")
          // Directory enumeration and correlation run outside serve. The deadline need not wait for the child to exit.
          : runLedgerReader(process.execPath, ["--import", ledgerReaderLoader(), ledgerReaderEntry, ledgerReaderArg, stateDir, JSON.stringify(subject)],
            { signal: controller.signal, killSignal: "SIGKILL" })
            .then(({ stdout }): LedgerRead => JSON.parse(stdout) as LedgerRead),
      ]);
    } finally {
      controller.abort();
    }
  }

  /** Terminal fates become the product's own supported stage evidence, once each. */
  private settle(actor: string, product: StoredProduct, observation: ProductPlanObservation, note?: string): StoredProduct {
    if (product.objectiveRevision !== observation.objectiveRevision || digest(productCasePlanText(product.brief)) !== observation.briefDigest) return product;
    const base = `pplan-op:${observation.operationId.slice(0, 32)}`;
    const terminal = observation.state === "proposed" ? { id: `${base}:proposed`, outcome: "proposed" as const, url: observation.proposal! }
      : observation.state === "refused" ? { id: `${base}:refused`, outcome: "failed" as const, url: undefined } : undefined;
    if (!terminal || product.stageEvidence.some((item) => item.id === terminal.id)) return product;
    return this.append(actor, product, { id: terminal.id, outcome: terminal.outcome, repository: observation.repository, url: terminal.url, note });
  }

  private append(actor: string, product: StoredProduct, item: { id: string; outcome: "queued" | "proposed" | "failed"; repository: { owner: string; name: string }; url?: string; note?: string }): StoredProduct {
    if (product.stageEvidence.some((known) => known.id === item.id)) return product;
    const saved = this.store.transition(actor, {
      version: "product-intent-v1", requestId: `pplan_${digest(`${product.id}:${item.id}`).slice(0, 48)}`, id: product.id,
      expectedRevision: product.revision, expectedObjectiveRevision: product.objectiveRevision,
      stageEvidence: [{ id: item.id, stage: "plan", outcome: item.outcome, objectiveRevision: product.objectiveRevision, observedAt: this.clock.iso(),
        references: [{ label: item.url === undefined ? "Target repository" : "Plan proposal", url: item.url ?? `https://github.com/${item.repository.owner}/${item.repository.name}` },
          ...(item.note === undefined || item.url === undefined ? [] : [{ label: item.note.slice(0, 120), url: item.url }])] }],
    });
    if (!saved.ok) throw new Fault(saved.code);
    return this.readProduct(actor, product.id);
  }

  // ── private journal: atomic, fsynced, owner-keyed ───────────────────────────────────────────────────────

  private paths(actor: string): Paths {
    if (!this.options.root || !isAbsolute(this.options.root)) throw new Fault("unavailable");
    const ownerKey = digest(actor);
    const directory = join(realpathSync(this.options.root), "state", "products", "v1", "plan-operations");
    return { directory, state: join(directory, `${ownerKey}.json`), kept: join(directory, `${ownerKey}.evidence.json`), ownerKey };
  }

  private ensureDirectory(paths: Paths): void {
    try { mkdirSync(paths.directory, { recursive: true, mode: 0o700 }); }
    catch (error) { void error; throw new Fault("unavailable"); }
    const info = lstatSync(paths.directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Fault("unavailable");
  }

  private syncDirectory(directory: string): void {
    const fd = openSync(directory, constants.O_RDONLY);
    try { this.sync(fd); } finally { closeSync(fd); }
  }

  private readJournal(paths: Paths): Journal {
    const raw = this.readPrivate(paths.state, PRODUCT_PLAN_OPERATION_LIMITS.stateBytes);
    if (raw === undefined) return { version: PRODUCT_PLAN_OPERATION_VERSION, ownerKey: paths.ownerKey, operations: {}, requests: {} };
    const parsed = journalSchema.safeParse(raw);
    if (!parsed.success || parsed.data.ownerKey !== paths.ownerKey) throw new Fault("corrupt");
    return parsed.data;
  }

  /** One private (owner-only, single-link, bounded) JSON file; undefined when it does not exist. */
  private readPrivate(file: string, limit: number): unknown {
    let fd: number | undefined;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink > 1 || (info.mode & 0o077) !== 0 || info.size > limit) throw new Fault("unavailable");
      const buffer = Buffer.alloc(info.size);
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, null);
        if (count === 0) break;
        size += count;
      }
      if (size !== info.size) throw new Fault("corrupt");
      try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)) as unknown; }
      catch (error) { void error; throw new Fault("corrupt"); }
    } catch (error) {
      if (errno(error, "ENOENT")) return undefined;
      throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  /** Atomic replace. A failure before the rename is `unavailable`; after it the outcome is unknowable. */
  private commit(paths: Paths, journal: Journal): void {
    this.writePrivate(paths, paths.state, JSON.stringify(journal), PRODUCT_PLAN_OPERATION_LIMITS.stateBytes);
  }

  private writePrivate(paths: Paths, file: string, body: string, limit: number): void {
    if (Buffer.byteLength(body) > limit) throw new Fault("capacity");
    this.ensureDirectory(paths);
    const temporary = join(paths.directory, `.${paths.ownerKey}.${randomUUID()}.pending`);
    let renamed = false;
    try {
      const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { fchmodSync(fd, 0o600); writeFileSync(fd, body, "utf8"); this.sync(fd); }
      finally { closeSync(fd); }
      renameSync(temporary, file);
      renamed = true;
      this.syncDirectory(paths.directory);
    } catch (error) {
      void error;
      if (!renamed && existsSync(temporary)) { try { unlinkSync(temporary); } catch (cleanup) { void cleanup; /* a stage that cannot be removed is reaped with the directory */ } }
      throw new Fault(renamed ? "outcome_unknown" : "unavailable");
    }
  }
}

// ── a drained queue asks for its next tasks (W1-T15897) ─────────────────────────────────────────────────────

/** PRIMARY CONTROL: the least time between two drained-queue plans of one instance; a new steer note skips it. */
export const DRAINED_QUEUE_IDLE_WINDOW_MS = 60 * 60 * 1000;
/** PRIMARY CONTROL: the wait before a plan run that failed again is tried once more; the first failure waits the window. */
export const DRAINED_QUEUE_FAILED_RETRY_MS = 24 * DRAINED_QUEUE_IDLE_WINDOW_MS;
/** PRIMARY CONTROL: how much of the target's own text one drained-queue brief carries. */
export const DRAINED_QUEUE_BRIEF_LIMITS = { mergedTitles: 20, excerptBytes: 16 * 1024 } as const;

export interface DrainedQueue {
  merged: ReadonlyArray<{ id: string; title: string }>;
  /** Work already in progress. A function is called only when a plan is about to start. */
  openPrTitles?: OpenPullRequests;
  /** Asked only right before a start: why no worker may start now, or `undefined`. */
  admissionHold: () => string | undefined;
}
export interface DrainedQueueReport {
  instance: string;
  /** Absent when the request could not be wired, so no route was chosen. */
  route?: "product" | "plan-expand";
  outcome: "started" | "in_flight" | "refused";
  reason: string;
  /** The process must stay up: a run is live, or one comes due without any new event to wake it. */
  hold: boolean;
  /** Set when only the clock holds the next run: a parked daemon that wakes then loses nothing. */
  dueAtMs?: number;
  /** The ledger's last row for this instance already says this, so a restarted daemon writes none. */
  repeat?: true;
}

/** Where a product keeps its direction, first match wins. A README describes what exists, so it is only the fallback. */
const ROADMAP_PATHS = ["ROADMAP.md", "docs/ROADMAP.md", "plan/roadmap.md"] as const;

/** What leads a plan: the file, the git id of its whole content, and the start of its text. */
export interface PlanDirection { path: string; id: string; excerpt: string }

/**
 * The repository's direction on `origin/main` as last fetched, which the daemon does each tick. The working tree is not
 * read: a dedicated daemon resets it only when `plan/` moves, so a merge of a roadmap elsewhere would stay unseen. Only a
 * regular file counts, since a linked one could carry a host file into a pull request.
 */
export async function readPlanDirection(checkout: string): Promise<PlanDirection | undefined> {
  const read = (args: string[]) => hostWorktreeGitAsync(checkout, args, { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
  const paths = [...ROADMAP_PATHS, "README.md"];
  const files = new Map((await read(["ls-tree", "origin/main", "--", ...paths])).split("\n")
    .flatMap((line) => { const file = /^100\d{3} blob ([a-f0-9]+)\t(.+)$/.exec(line); return file ? [[file[2]!, file[1]!] as const] : []; }));
  const path = paths.find((name) => files.has(name));
  if (path === undefined) return undefined;
  const id = files.get(path)!;
  const text = Buffer.from(await read(["cat-file", "blob", id]), "utf8");
  return { path, id, excerpt: text.subarray(0, DRAINED_QUEUE_BRIEF_LIMITS.excerptBytes).toString("utf8").replaceAll("\0", "") };
}

// ── the tasks that open pull requests add to the plan (W1-T18974) ───────────────────────────────────────────

/** PRIMARY CONTROL: how many new heads one plan reads, how many at once, and how much of a brief their tasks may fill. */
export const OPEN_PLAN_TASK_LIMITS = { reads: 20, parallel: 5, listBytes: 8 * 1024, titleChars: 256 } as const;
/** GitHub lists at most this many files of one pull request, and does not say when it left some out. */
const PULL_FILES_LISTED = 3000;

export interface OpenPlanTask { id: string; title: string }
/** What a pull request adds to the plan. `unread` means that this is not known in full, which is not the same as nothing. */
export type OpenPlanTasks = readonly OpenPlanTask[] | "unread";
/** `title` reads `#<number> <title>`. A plain string is such a title alone. */
export type OpenPullRequest = string | { title: string; tasks: OpenPlanTasks };
export type OpenPullRequests = readonly OpenPullRequest[] | (() => readonly OpenPullRequest[] | Promise<readonly OpenPullRequest[]>);
export interface OpenPullRequestRow { number: number; title?: string; headRefOid?: string }

export const readOpenPullRequests = async (source: OpenPullRequests = []): Promise<readonly OpenPullRequest[]> => typeof source === "function" ? source() : source;

const pullFilesSchema = z.array(z.object({ filename: z.string(), status: z.string(), additions: z.number(), previous_filename: z.string().optional() }));
const addedRecordsSchema = z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/), title: z.string() })).nullable();
const isPlanTaskFile = (path: string) => path === planMonolithFile || (posix.dirname(path) === shardDirectory && /\.ya?ml$/.test(path));
/** A pull request's text is untrusted: on one line and cut to length, it cannot pass for a heading or another item. */
const oneLine = (text: string) => {
  const chars = [...text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()];
  return chars.length > OPEN_PLAN_TASK_LIMITS.titleChars ? `${chars.slice(0, OPEN_PLAN_TASK_LIMITS.titleChars - 1).join("")}…` : chars.join("");
};

/**
 * The tasks a pull request adds, from the pages of `pulls/{n}/files` and the lines each file adds. A new file holds whole
 * records. In a changed file the patch shows only parts of them, so an `id:` line it adds makes the answer `unread`.
 */
export function openPlanTasks(pages: unknown, added: Readonly<Record<string, readonly string[]>>): OpenPlanTasks {
  const files = pullFilesSchema.parse((pages as unknown[]).flat());
  if (files.length >= PULL_FILES_LISTED) return "unread";
  const tasks: OpenPlanTask[] = [];
  for (const file of files) {
    if (file.status === "removed" || !isPlanTaskFile(file.filename)) continue;
    const lines = added[file.filename] ?? [];
    // GitHub sends no patch for a large file.
    if (lines.length !== file.additions) return "unread";
    if (file.status !== "added") {
      const movedIn = file.previous_filename !== undefined && !isPlanTaskFile(file.previous_filename);
      if (movedIn || lines.some((line) => /^[\s-]*(\{(.*[\s,])?)?["']?id["']?\s*:/.test(line))) return "unread";
      continue;
    }
    let records: ReturnType<typeof addedRecordsSchema.safeParse>;
    try { records = addedRecordsSchema.safeParse(parseYaml(lines.join("\n"), { logLevel: "error" })); }
    catch (error) { void error; return "unread"; /* text that is no YAML may still hold a task */ }
    if (!records.success) return "unread";
    tasks.push(...(records.data ?? []).map(({ id, title }) => ({ id, title: oneLine(title) })));
  }
  return tasks;
}

/**
 * Lists the open pull requests with the tasks each adds. An open row does not say which files its pull request changes, so
 * each one is read, once for each head. A failed read is not kept: the next plan tries it again.
 */
export function openPullRequestReader(options: {
  repository: { owner: string; name: string };
  rows: () => readonly OpenPullRequestRow[] | undefined;
  addedLines: (pages: unknown) => Record<string, string[]>;
  text?: (args: string[], opts: { maxBuffer: number; timeout: number }) => Promise<string>;
}): () => Promise<Array<{ title: string; tasks: OpenPlanTasks }>> {
  const { owner, name } = options.repository;
  const text = options.text ?? ghTextAsync;
  const kept = new Map<number, { head: string; tasks: Promise<OpenPlanTasks> }>();
  const read = async (number: number): Promise<OpenPlanTasks> => {
    const pages: unknown = JSON.parse(await text(["api", "--paginate", "--slurp", `repos/${owner}/${name}/pulls/${number}/files?per_page=100`],
      { maxBuffer: 16 * 1024 * 1024, timeout: 20_000 }));
    return openPlanTasks(pages, options.addedLines(pages));
  };
  return async () => {
    const rows = options.rows() ?? [];
    for (const number of kept.keys()) if (!rows.some((row) => row.number === number)) kept.delete(number);
    let reads = 0;
    const tasksOf = ({ number, headRefOid: head }: OpenPullRequestRow): Promise<OpenPlanTasks> | "unread" => {
      const held = kept.get(number);
      if (held !== undefined && held.head === head) return held.tasks;
      if (head === undefined || reads >= OPEN_PLAN_TASK_LIMITS.reads) return "unread";
      reads++;
      const tasks: Promise<OpenPlanTasks> = read(number).catch((error: unknown) => {
        void error;
        if (kept.get(number)?.tasks === tasks) kept.delete(number);
        return "unread"; // The brief says so, and the planner opens the pull request itself.
      });
      kept.set(number, { head, tasks });
      return tasks;
    };
    const answers = new Map<number, OpenPlanTasks>();
    const queue = [...rows];
    await Promise.all(Array.from({ length: OPEN_PLAN_TASK_LIMITS.parallel }, async () => {
      for (let row = queue.shift(); row !== undefined; row = queue.shift()) answers.set(row.number, await tasksOf(row));
    }));
    return rows.map(({ number, title }) => ({ title: `#${number} ${title ?? "(title unread)"}`, tasks: answers.get(number)! }));
  };
}

/** One line for each open pull request and, below it, one for each task it adds. Tasks past the byte limit read as unread. */
export function openPullRequestList(open: readonly OpenPullRequest[]): string {
  let room: number = OPEN_PLAN_TASK_LIMITS.listBytes;
  return open.flatMap((pull) => {
    const { title, tasks } = typeof pull === "string" ? { title: pull, tasks: [] } : pull;
    const lines = tasks === "unread" ? [] : tasks.map((task) => `  - adds ${task.id}: ${task.title}`);
    const bytes = Buffer.byteLength(lines.join("\n"));
    const shown = tasks !== "unread" && bytes <= room;
    if (shown) room -= bytes;
    return [`- ${title.replaceAll("\n", " ")}`, ...(shown ? lines : ["  - The tasks it adds are unread: open this pull request before you plan."])];
  }).join("\n");
}

/** W1-T17980: led by a README, a third of the site and console builds of 2026-12-15..22 changed only docs or removed code. */
const WHAT_TO_PLAN = [
  "How to choose the tasks:",
  "- Take the earliest roadmap goal that still has work left, and name that goal in each task's rationale. Goals marked",
  "  proposed come after every decided one. With no roadmap, choose what a user of the product would miss most.",
  "- Each task changes something a user can see, do or rely on. Say in its rationale what the user notices.",
  "- Put a README, docs or cleanup edit inside the task that makes it necessary, never in a task of its own. The one",
  "  exception is text that misleads a user today.",
  "- Prefer tasks that edit different files, so that they can be built at the same time.",
  "- If nothing left is worth building, answer CLEAR and say what you checked. No task is better than a filler task.",
].join("\n");

/** W1-T18768: one operator answer to a question a plan run asked. `question` is absent when its ledger row is gone. */
export interface PlanAnswer { issue: number; at: string; answer: string; question?: string }

/** PRIMARY CONTROL: how much answered text one brief holds. The product route refuses a plan whose brief is over its own limit. */
export const PLAN_ANSWER_LIMITS = { textBytes: 2 * 1024, totalBytes: 12 * 1024, questionDays: 60 } as const;

/** At most `bytes` of `text`, saying so when it was cut. A character the cut splits is dropped whole. */
const bounded = (text: string, bytes: number): string => {
  const buffer = Buffer.from(text, "utf8");
  return buffer.length <= bytes ? text : `${new TextDecoder("utf-8").decode(buffer.subarray(0, bytes), { stream: true })} (cut here; the issue has the rest)`;
};

/** The settled answers as one brief section, newest first, and indented so that none of it reads as a harness heading. */
function planAnswersSection(answers: readonly PlanAnswer[]): string {
  const inside = (text: string) => bounded(text.trim(), PLAN_ANSWER_LIMITS.textBytes).replace(/\r\n?|\n/g, "\n    ");
  let room: number = PLAN_ANSWER_LIMITS.totalBytes;
  const shown: string[] = [];
  for (const { issue, at, answer, question } of answers) {
    const text = `  Issue #${issue}, answered ${at}\n    Question: ${question === undefined ? "(not on record; read the issue)" : inside(question)}\n    Answer: ${inside(answer)}`;
    room -= Buffer.byteLength(text);
    if (room < 0) break;
    shown.push(text);
  }
  const left = answers.slice(shown.length).map(({ issue }) => `#${issue}`);
  return ["The operator has settled these questions, which earlier plan runs asked. Plan by the answers, and do not ask them again:", ...shown,
    ...(left.length > 0 ? [`  Also answered, too long to show here. Read these issues before you plan: ${left.join(", ")}`] : [])].join("\n");
}

/** The brief both routes share. The target's text is indented, so none of it reads as a harness heading. */
export function drainedQueueBrief(repository: { owner: string; name: string }, direction: PlanDirection | undefined, merged: DrainedQueue["merged"],
  openPrs: readonly OpenPullRequest[] = [], answers: readonly PlanAnswer[] = []): string {
  const base = `https://github.com/${repository.owner}/${repository.name}`;
  const { path, excerpt = "" } = direction ?? {};
  const titles = merged.slice(-DRAINED_QUEUE_BRIEF_LIMITS.mergedTitles).map((task) => `- ${task.id}: ${task.title.replaceAll("\n", " ")}`);
  return [
    `Plan the next tasks for ${repository.owner}/${repository.name}. Its queue has no dispatchable task left: add the work that comes after`,
    "what is already merged. Do not repeat merged work, and never delete a task.",
    WHAT_TO_PLAN,
    ...(answers.length > 0 ? [planAnswersSection(answers)] : []),
    `Research source, to cite in every new task: ${path === undefined ? base : `${base}/blob/HEAD/${path}`}`,
    `Last merged tasks:\n${titles.join("\n") || "- none yet"}`,
    ...(openPrs.length > 0 ? ["Open pull requests, already in progress. Do not repeat this work, and do not depend on it being merged:\n" +
      openPullRequestList(openPrs)] : []),
    path === undefined ? "The repository has no roadmap or README." : `${path}:\n  ${excerpt.replaceAll("\n", "\n  ")}`,
  ].join("\n\n");
}

export type RegisteredProduct =
  | { state: "registered"; actor: string; product: StoredProduct; reason?: never }
  | { state: "unregistered"; reason?: never }
  | { state: "unreadable"; reason: string };

/**
 * The saved product bound to this repository under `root`. Owner records are keyed by a digest of the actor, so only the
 * given actors can be read; records with no actor to read them are `unreadable`, never "not a product".
 */
export function findRegisteredProduct(root: string, actors: readonly string[], repository: { owner: string; name: string }): RegisteredProduct {
  if (actors.length === 0) {
    try {
      return readdirSync(join(root, "state", "products", "v1")).some((name) => /^[a-f0-9]{64}\.json$/.test(name))
        ? { state: "unreadable", reason: "operator_identity_missing" } : { state: "unregistered" };
    } catch (error) {
      return errno(error, "ENOENT") ? { state: "unregistered" } : { state: "unreadable", reason: String((error as Error).message) };
    }
  }
  const store = new ProductIntentStore({ root });
  const wanted = `${repository.owner}/${repository.name}`.toLowerCase();
  for (const actor of actors) {
    const list = store.list(actor);
    if (!list.ok) return { state: "unreadable", reason: list.code };
    for (const { id } of list.value) {
      const read = store.read(actor, id);
      if (!read.ok) return { state: "unreadable", reason: read.code };
      const bound = read.value.repository;
      if (bound && `${bound.owner}/${bound.name}`.toLowerCase() === wanted) return { state: "registered", actor, product: read.value };
    }
  }
  return { state: "unregistered" };
}

/** The gateway runs `create` or `clarify` only; this spawn turns the expand lane's own `create` argument into `expand`. */
export function planExpandSpawn(base: typeof spawn = spawn): typeof spawn {
  return ((command: string, args: string[], options: object) => base(command,
    args.map((arg, index) => index === 1 && args[0] === "plan" && arg === "--mode=create" ? "--mode=expand" : arg), options)) as typeof spawn;
}

const drainedMarkerSchema = z.object({
  operationId: z.string().regex(/^[a-f0-9]{64}$/), since: z.string().datetime(), startedAt: z.string().datetime(),
  merged: z.array(z.string()), steerAt: z.string().optional(),
  /** Runs before this one, in a row, that ended without an answer. */
  failures: z.number().int().nonnegative().optional(),
  /** Git id of the roadmap that run was given. */
  roadmap: z.string().optional(),
}).strict();
/** W1-T18768: the run `operationId` was given the operator's answers accepted after `from` and up to `to`. A file of its own: the run record is strict,
 * so an older daemon started by a rollback would refuse a record with a field it does not know, and would never plan again. */
const planAnswerWindowSchema = z.object({ operationId: z.string(), from: z.string().datetime(), to: z.string().datetime() }).strict();
type DrainedMarker = z.infer<typeof drainedMarkerSchema>;

export interface DrainedQueuePlannerOptions {
  repository: { owner: string; name: string };
  stateDir: string;
  /** The instance's own checkout of the repository. */
  checkout: string;
  ledgerPath: string;
  findProduct: () => RegisteredProduct;
  proposeProduct: (actor: string, command: ProductPlanProposal, nextTasks: string, answered?: string) => Promise<ProductPlanOperationResult>;
  /** The product route's hand-off, read here only for what it still has in flight. */
  gateway: PlanHandoffPort;
  /** The unregistered route's hand-off: its `productPlan` child must run `--mode=expand` ({@link planExpandSpawn}). */
  expand: PlanHandoffPort;
  /** W1-T18324: true while a run for the operator's notes is recorded; this planner then waits its turn. */
  notesRunRecorded?: () => boolean;
  clock?: Clock;
  isAlive?: (pid: number) => boolean;
}

/**
 * What a handed-off plan run is doing. Its own `ratify.cli_*` rows answer, also across a restart of this process. A nonzero
 * exit after its plan pull request opened is still `ended` (W1-T18380): the gate did not pass, but there is a plan.
 */
export async function planRunState(source: { ledgerPath: string; ports: readonly PlanHandoffPort[]; isAlive?: (pid: number) => boolean },
  run: { operationId: string; since: string }): Promise<"live" | "ended" | "failed" | "unread"> {
  const taskId = productPlanLedgerTaskId(run.operationId);
  if (source.ports.some((port) => port.inFlight?.(taskId))) return "live";
  const read = await readLedgerUnionRawLinesAsync(dirname(source.ledgerPath),
    { sinceTs: run.since, refuseIncomplete: true, keep: (line) => line.includes(taskId) || line.includes("pr.opened") });
  if (read.unread.length > 0) return "unread";
  const all = parseEvidenceLines(read.rawLines);
  const rows = all.filter((row) => row.task_id === taskId);
  const exit = rows.find((row) => row.step === "ratify.cli_exited" || row.step === "ratify.handoff_failed");
  if (exit !== undefined) {
    if (exit.step !== "ratify.cli_exited") return "failed";
    if (exit.code === 0) return "ended";
    // `rmd plan` writes `pr.opened` under its own run id, so it is matched by lane and time, not by operation id.
    const at = (row: Record<string, unknown>) => Date.parse(String(row.ts));
    const opened = all.some((row) => row.step === "pr.opened" && row.lane === "plan" && row.plan_only === true &&
      at(row) >= Date.parse(run.since) && at(row) <= at(exit));
    return opened ? "ended" : "failed";
  }
  const pid = rows.find((row) => row.step === "ratify.cli_started")?.pid;
  return typeof pid === "number" && (source.isAlive ?? processAlive)(pid) ? "live" : "failed";
}

const planIssueOf = (origin: unknown): number | undefined => {
  const number = typeof origin === "string" ? /^issue#(\d+):/.exec(origin)?.[1] : undefined;
  return number === undefined ? undefined : Number(number);
};

/**
 * W1-T18768: the operator's answers to questions that plan runs asked. The instance's own ledger holds only replies to its own
 * repository's questions, so an answer for another product cannot be here. A read that is not complete is never "no answer".
 */
export function planAnswerReader(ledgerPath: string): {
  /** Each question answered after `sinceTs`, once, with its newest answer, newest first. */
  after(sinceTs: string, nowMs: number): Promise<PlanAnswer[] | "unread">;
} {
  const stateDir = dirname(ledgerPath);
  const rowsOf = async (steps: readonly string[], sinceMs: number) => {
    const read = await readLedgerUnionRawLinesAsync(stateDir, { sinceTs: fixedClock(sinceMs).iso(), refuseIncomplete: true, step: steps, keep: (line) => line.includes("PLAN-") });
    if (!read.ok || read.unread.length > 0) return "unread" as const;
    return parseEvidenceLines(read.rawLines).filter((row) => steps.includes(String(row.step)) &&
      typeof row.task_id === "string" && row.task_id.startsWith("PLAN-") && Date.parse(String(row.ts)) > sinceMs);
  };
  const isNewest = ({ issue }: { issue: number }, index: number, all: ReadonlyArray<{ issue: number }>) => all.findIndex((other) => other.issue === issue) === index;
  /** `answers` with their questions. A plan pull request that needs a person also carries a plan run's id, so a reply to that is left out. */
  const asked = async (answers: readonly PlanAnswer[]): Promise<PlanAnswer[] | "unread"> => {
    if (answers.length === 0) return [];
    const oldest = Math.min(...answers.map(({ at }) => Date.parse(at)));
    const rows = await rowsOf(["plan.grill_opened", "plan.verdict", "escalation.issue_opened"], oldest - PLAN_ANSWER_LIMITS.questionDays * 86_400_000);
    if (rows === "unread") return rows;
    return answers.flatMap((answer) => {
      const last = (step: string) => rows.filter((row) => row.step === step && typeof row.issue_url === "string" &&
        row.issue_url.endsWith(`/issues/${answer.issue}`) && Date.parse(String(row.ts)) <= Date.parse(answer.at)).at(-1);
      const opened = last("plan.grill_opened"), escalated = last("escalation.issue_opened");
      if (opened === undefined && escalated !== undefined && escalated.class !== "GRILL") return [];
      const question = opened && rows.find((row) => row.step === "plan.verdict" && row.action === "grill" && row.run_id === opened.run_id)?.detail;
      return [typeof question === "string" && question.trim() ? { ...answer, question } : answer];
    });
  };
  // The planner asks on every idle poll, so only the time since the last whole read is read again. The minute of overlap catches a
  // row that was stamped before that read and written after it; an issue counts once however often its answer is read.
  let kept: { sinceMs: number; readToMs: number; answers: PlanAnswer[]; others: Set<string> } | undefined;
  return {
    async after(sinceTs, nowMs) {
      // With no plan run on record there is no lower end, and one broken archive from long ago must not stop the first plan.
      const sinceMs = Math.max(Date.parse(sinceTs), nowMs - PLAN_ANSWER_LIMITS.questionDays * 86_400_000);
      const from = kept !== undefined && kept.sinceMs <= sinceMs ? kept : { sinceMs, readToMs: sinceMs, answers: [], others: new Set<string>() };
      const rows = await rowsOf(["panel.question_answered"], from.readToMs);
      if (rows === "unread") return rows;
      const keyOf = ({ issue, at }: PlanAnswer) => `${issue} ${at}`;
      const known = new Set([...from.answers.map(keyOf), ...from.others]);
      const seen = rows.flatMap((row): PlanAnswer[] => {
        const issue = planIssueOf(row.origin);
        return issue === undefined || typeof row.answer !== "string" || !row.answer.trim() ? [] : [{ issue, at: String(row.ts), answer: row.answer }];
      }).filter((answer) => !known.has(keyOf(answer)));
      const fresh = await asked(seen);
      if (fresh === "unread") return fresh;
      const planning = new Set(fresh.map(keyOf));
      const answers = [...fresh, ...from.answers].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).filter(isNewest);
      kept = { sinceMs: from.sinceMs, readToMs: Math.max(from.readToMs, nowMs - 60_000), answers,
        others: new Set([...from.others, ...seen.map(keyOf).filter((key) => !planning.has(key))]) };
      return answers.filter(({ at }) => Date.parse(at) > sinceMs);
    },
  };
}

const drainedMarkerPath = (stateDir: string, { owner, name }: { owner: string; name: string }) => join(stateDir, `drained-queue-plan.${owner}.${name}.json`);

/** The drained queue's last recorded run, for another planner of the same repository. An unreadable record starts none itself. */
export function drainedQueueRun(stateDir: string, repository: { owner: string; name: string }): { operationId: string; since: string } | undefined {
  try { return drainedMarkerSchema.parse(JSON.parse(readFileSync(drainedMarkerPath(stateDir, repository), "utf8"))); }
  catch (error) { void error; return undefined; /* that planner's own row names an unreadable record */ }
}

/**
 * One plan run per drained instance, by either route. The marker is the single-flight record; a finished run re-arms
 * only after a newly merged task, a newer steer note, a changed roadmap (W1-T17980) or a new answer to a planning question (W1-T18768), so a plan
 * closed unmerged is not simply asked for again. A run that FAILED gave no plan to close, so it is tried again after the window and from then on
 * once a day (W1-T17979), with the answers that run was given.
 */
export function drainedQueuePlanner(options: DrainedQueuePlannerOptions): (queue: DrainedQueue) => Promise<DrainedQueueReport> {
  const { owner, name } = options.repository;
  const instance = `${owner}/${name}`;
  const clock = options.clock ?? systemClock;
  const markerPath = drainedMarkerPath(options.stateDir, options.repository);
  const answersPath = markerPath.replace(/\.json$/, ".answers.json");
  let refused: { key: string; reason: string; at: number } | undefined;
  const answerRows = planAnswerReader(options.ledgerPath);
  // A run read as ended is not read from the ledger again by this process.
  let ended: { operationId: string; failed: boolean } | undefined;

  const readMarker = (): { marker?: DrainedMarker; reason?: never } | { marker?: never; reason: string } => {
    try { return { marker: drainedMarkerSchema.parse(JSON.parse(readFileSync(markerPath, "utf8"))) }; }
    catch (error) { return errno(error, "ENOENT") ? {} : { reason: `run_marker_unreadable: ${String((error as Error).message).slice(0, 200)}` }; }
  };
  const save = (path: string, value: unknown) => {
    mkdirSync(options.stateDir, { recursive: true });
    writeFileSync(`${path}.pending`, JSON.stringify(value), "utf8");
    renameSync(`${path}.pending`, path);
  };
  // The answers first: a crash between the two leaves a window that names no recorded run, and its answers are given again.
  const writeMarker = (marker: DrainedMarker, given: { from: string; to: string }) => {
    save(answersPath, { operationId: marker.operationId, ...given });
    save(markerPath, marker);
    ended = undefined;
  };
  /** What that run was given. A run an older daemon started has none, or another run's: then its start is where the answers begin. */
  const answersGiven = (marker: DrainedMarker): { from: string; to: string } => {
    const atStart = { from: marker.startedAt, to: marker.startedAt };
    try {
      const { operationId, from, to } = planAnswerWindowSchema.parse(JSON.parse(readFileSync(answersPath, "utf8")));
      return operationId === marker.operationId ? { from, to } : atStart;
    } catch (error) { void error; return atStart; /* absent or damaged: counting from the run's start may repeat an answer, never lose one */ }
  };
  const runState = (marker: DrainedMarker) => planRunState(
    { ledgerPath: options.ledgerPath, ports: [options.gateway, options.expand], isAlive: options.isAlive }, marker);

  const alreadyLedgered = async (report: DrainedQueueReport): Promise<boolean> => {
    const read = await readLedgerUnionRawLinesAsync(dirname(options.ledgerPath), {
      sinceTs: fixedClock(clock.now() - 24 * DRAINED_QUEUE_IDLE_WINDOW_MS).iso(),
      keep: (line) => line.includes("product_plan.drained_queue"),
    });
    const last = parseEvidenceLines(read.rawLines)
      .filter((row) => row.step === "product_plan.drained_queue" && row.instance === report.instance).at(-1);
    return last?.route === report.route && last?.outcome === report.outcome && last?.reason === report.reason;
  };

  const decide = async (queue: DrainedQueue): Promise<DrainedQueueReport> => {
    const found = options.findProduct();
    const route = found.state === "unregistered" ? "plan-expand" : "product";
    const report = (outcome: DrainedQueueReport["outcome"], reason: string, hold = false): DrainedQueueReport =>
      ({ instance, route, outcome, reason, hold });
    if (found.state === "unreadable") return report("refused", `product_registry_unreadable: ${found.reason}`);
    const { marker, reason: unreadable } = readMarker();
    if (unreadable !== undefined) return report("refused", unreadable);
    if (marker && marker.operationId !== ended?.operationId) {
      const state = await runState(marker);
      if (state === "live" || state === "unread") return report("in_flight", state === "live" ? "plan_run_live" : "ledger_unreadable", true);
      ended = { operationId: marker.operationId, failed: state === "failed" };
    }
    const failures = marker && ended?.failed ? (marker.failures ?? 0) + 1 : 0;
    const product = found.state === "registered" ? found.product : undefined;
    const steerAt = product && unansweredSteerNotes(product).map((note) => note.at).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
    const steered = steerAt !== undefined && (marker?.steerAt === undefined || Date.parse(steerAt) > Date.parse(marker.steerAt));
    const merged = queue.merged.map((task) => task.id);
    const direction = await readPlanDirection(options.checkout);
    const roadmap = direction?.path === "README.md" ? undefined : direction?.id;
    const redirected = roadmap !== undefined && roadmap !== marker?.roadmap;
    const due = !marker || steered || redirected || merged.some((id) => !marker.merged.includes(id));
    // W1-T18768: a failed run answered nothing, so its answers go to the next one too. Only an answer it was not given makes a run fresh.
    const lastGiven = marker ? answersGiven(marker) : { from: fixedClock(0).iso(), to: fixedClock(0).iso() };
    const answersFrom = failures > 0 ? lastGiven.from : lastGiven.to;
    const answersAskedAt = clock.iso();
    const answers = await answerRows.after(answersFrom, Date.parse(answersAskedAt));
    // A plan that is due waits for the read: started without it, it could ask a settled question again.
    if (answers === "unread") return report("refused", "answers_unreadable: the ledger that holds the operator's answers could not be read whole", due);
    const fresh = due || answers.some(({ at }) => Date.parse(at) > Date.parse(lastGiven.to));
    if (!fresh && failures === 0) return report("refused", "awaits_merged_task_or_steer");
    const produced = (product?.stageEvidence ?? []).filter((entry) => entry.stage === "plan" && PRODUCED_PLAN_OUTCOMES.has(entry.outcome))
      .map((entry) => Date.parse(entry.observedAt) || 0);
    const lastPlanAt = Math.max(0, marker ? Date.parse(marker.startedAt) : 0, ...produced);
    if (!steered && clock.now() - lastPlanAt < DRAINED_QUEUE_IDLE_WINDOW_MS) return { ...report("refused", "idle_window", true), dueAtMs: lastPlanAt + DRAINED_QUEUE_IDLE_WINDOW_MS };
    // The daily retry never keeps an idle daemon up: a parked one wakes once a day for upkeep and asks then.
    if (!fresh && failures > 1 && clock.now() - lastPlanAt < DRAINED_QUEUE_FAILED_RETRY_MS) return report("refused", "plan_run_failed_again");
    const answered = answers.length > 0 ? digest(answers.map(({ issue, at }) => [issue, at])) : undefined;
    const key = digest([merged, steerAt ?? null, product?.revision ?? null, ...(failures > 0 ? [failures] : []), ...(roadmap !== undefined ? [roadmap] : []),
      ...(answered !== undefined ? [answered] : [])]);
    if (refused?.key === key && clock.now() - refused.at < DRAINED_QUEUE_IDLE_WINDOW_MS) return report("refused", refused.reason);
    const holdNow = () => options.notesRunRecorded?.() ? "notes_plan_run_live" : queue.admissionHold();
    let held = holdNow();
    if (held !== undefined) return report("refused", held, true);
    // Read once nothing else stops the plan. The read takes time, so the holds are asked again.
    const openPrs = await readOpenPullRequests(queue.openPrTitles);
    held = holdNow();
    if (held !== undefined) return report("refused", held, true);
    const refuse = (reason: string) => { refused = { key, reason, at: clock.now() }; return report("refused", reason); };

    const startedAt = clock.iso();
    const brief = drainedQueueBrief(options.repository, direction, queue.merged, openPrs, answers);
    // Answers this run is not given stay waiting for the next one.
    const given = { from: answersFrom, to: answersAskedAt }, waiting = { from: answersFrom, to: answersFrom };
    const next = { startedAt, merged, ...(steerAt !== undefined ? { steerAt } : {}), ...(failures > 0 ? { failures } : {}),
      ...(roadmap !== undefined ? { roadmap } : {}) };
    if (found.state === "registered") {
      const result = await options.proposeProduct(found.actor, { requestId: `drained_${key.slice(0, 48)}`, productId: found.product.id,
        expectedRevision: found.product.revision, expectedObjectiveRevision: found.product.objectiveRevision }, brief,
        // A steer note takes the place of this brief, answers and all.
        steerAt === undefined ? answered : undefined);
      if (!result.ok) return refuse(result.detail ? `${result.code}: ${result.detail}` : result.code);
      const { observation, replayed } = result.value;
      // A replay is a run from before this request. One that has ended was given what its own record says.
      writeMarker({ ...next, operationId: observation.operationId, since: observation.requestedAt },
        replayed && observation.state !== "pending" ? { from: answersFrom, to: lastGiven.to } : replayed || steerAt !== undefined ? waiting : given);
      if (!replayed) return report("started", "queue_drained", true);
      return observation.state === "pending" ? report("in_flight", "plan_operation_pending", true) : report("refused", `plan_operation_${observation.state}`);
    }
    if (options.expand.productPlan === undefined) return refuse("handoff_unavailable");
    const operationId = digest(`drained-expand\n${instance}\n${startedAt}`);
    // Written before the hand-off: a crash after this line never starts a second run for the same merged work.
    writeMarker({ ...next, operationId, since: startedAt }, given);
    // The gateway ledgers the child's fate and is not expected to reject.
    void options.expand.productPlan({ operationId, mode: "create", brief, repoRoot: options.checkout })
      .catch((error: unknown) => { process.stderr.write(`drained-queue plan hand-off rejected: ${String(error)}\n`); });
    return report("started", "queue_drained", true);
  };

  // Only the first report of a process is compared: after it the daemon remembers what it wrote.
  let compared = false;
  return async (queue) => {
    const report = await decide(queue);
    if (compared) return report;
    compared = true;
    return await alreadyLedgered(report) ? { ...report, repeat: true } : report;
  };
}

if (import.meta.main && process.argv[2] === ledgerReaderArg) {
  void readProductPlanLedgerEvidence(process.argv[3]!, JSON.parse(process.argv[4]!) as LedgerSubject).then(
    (evidence) => process.stdout.write(JSON.stringify(evidence)),
    (error: unknown) => { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; },
  );
}
