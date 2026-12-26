import { execFile, execFileSync } from "node:child_process";
import { withGuardrailAttempt } from "./benchmark-run.js";
import { setTimeout as waitForRegistryPoll } from "node:timers/promises";
import { observeSelectedRegistrySync, selectedRegistryObserverInContext, type SelectedRegistryObserver } from "./selected-registry-consumers.js";
import { LoopBoundedChildTimeout } from "./loop-bounded-child.js";
import { execFileRouted } from "./spawn-helper.js";
import { hostWorktreeGit } from "./worktree-git.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { slug as kebabSlug } from "./feedback-docket.js";
// Mock the mutable fs default export; named node:fs bindings are non-configurable.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, extname, join, resolve as resolvePath } from "node:path";
import type { MergedResolver, Plan, Task } from "./plan.js";
import { isPlacedTestPath, missingDeclaredPaths, placementImports, placementSubsystemMap, parseTasksFromYaml, PlanError, RETIREMENT_REASONS, TASK_TYPES, unmetDependencies, loadPlanAtRefAsync, type PlanBlobCache } from "./plan.js";
import { declaresDesignInvariant, designContractChanged, designCreatedPaths, INVARIANT_DECL_RE, invariantSlugViolations, lintPlan, lintTask, MINTED_TASK_ID_RE, NO_INVARIANTS_RE, planGateProofViolations, promoteIntroducedPlanOnlyDiagnostics, type LintOpts, type LintViolation } from "./task-linter.js";
import { DUPLICATE_SLUG_SHINGLE_K, literalTestTitlesIn, workflowPaths } from "./task-linter.js";
import { bestNearDuplicate, type DuplicateCorpusEntry } from "./knowledge-dedup.js";
import type { GhFailureReason } from "./status.js";
import { isGhRateLimitError } from "./status.js";

/** Structurally includes `LintViolation` and `draft-parse` without widening the linter's union. */
export type DraftLintViolation = RelintViolation;
import { callSiteCandidates, MAX_RELINT_ATTEMPTS, relintGuidanceLines, type RelintViolation } from "./relint.js";
import { draftAccountRow, draftFallthrough, finalizeDraftAttempt, missDraftContract, observeDraftAccount, observeDraftFallback,
  settleDraftAccount, type DraftAccounts } from "./draft-account.js";
import { appendLedger } from "./ledger.js";
import { appendThreadEvent, captureInboxInput, verifiedInboxInput, type InboxCausalScope, type InboxInputReference, type ThreadEvent, type ThreadEventKind, type ThreadMessageExtra, type ThreadStoreDeps } from "./inbox-thread.js";
import { fleetExecutionEligible, inboxKind, isAgeOnlyInboxInformation } from "./inbox-owner.js";
import { skillEvalApprovalRefusal, skillEvalInboxStatus } from "./skill-eval-gate.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { defaultGetProcessStartTime, isHolderStale, readFileIfExists, reclaimStaleLock, writeAtomic, writeAtomicAsync } from "./fs-race-safe.js";
import { GIT_FETCH_KILL_GRACE_MS } from "./git-fetch-retry.js";
import { buildPlanPrBody, buildPlanPrCommitMessage, CHANGED_FILES_HEADING, filingAcceptanceCriteria, type PlanPrBodyOpts } from "./plan-pr-emitter.js";
import { fitConventionalTitle } from "./commit-message.js";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { EXISTING_TEST_SCOPE_RULES, GUARD_CRITERION_RULES } from "./proof-grammar.js";
import { placeTest } from "./test-placement.js";
import { grepPatternReadsAsAbsence, repairDraftedFragment } from "./draft-repair.js";
import { readInstanceRegistryText } from "./instance-mode.js";
import { parseInstanceRegistry } from "./instance-registry.js";
import { loadManagedRepos } from "./managed-repos.js";
import { workerLedgerFields, workerTranscript, type WorkerResult } from "./worker.js";
import type { InterpretReplyResult } from "./reply-interpreter.js";
import { isMap, isNode, isScalar, isSeq, parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { loadMounts, mountsPath, type CapabilityLadder, type Mount } from "./mounts.js";
import { openWeightCandidatesForCapability, openWeightCapabilityForRequestedModel, CashDraftResumeBlockedError, CashDraftSkippedError,
  OpenWeightRequestTooLargeError, OPENWEIGHT_MAX_COMPLETION_TOKENS, type CashDraftFit, type CashDraftFitInput } from "./worker-provider.js";
import { mechanicalAskPurpose, inboxMechanicalTaskDigest, inboxMechanicalProposalDigest, isMechanicalProducerObject, isVerificationProducerObject, type MechanicalAskPurpose, type InboxRetirementView } from "./inbox-retirement.js";
import { inboxDismissalReceipt } from "./inbox-dismissal-audit.js";
import { DEFAULT_DEPENDS_ON_SHORTLIST_K, dependsOnShortlistWithDependencies, pathsInText, shortlistRecall, type DependsOnCandidateRow, type ShortlistRecall } from "./depends-on-candidates.js";

/**
 * Ratification core (MASTER-PLAN P25(i), W1-T110; docs/forensics/inbox.md): only READY surfaces
 * [research: hitl-approval-fatigue-2026]. runDraftRung uses an LLM; classifyProposal is pure.
 */

// ── Evidence anchors + triggers (proposal-level facts, supplied by the registry) ──────────

/** Readiness evidence checked against main. */
export interface EvidenceAnchor {
  /** Assertion rendered in not-ready reasons. */
  description: string;
  /** Literal/regex pattern `git grep` checks for on the target ref. */
  pattern: string;
  /** Repo-relative path to grep within; omitted greps the whole tree. */
  path?: string;
}

/** A named, not-yet-fired precondition (MASTER-PLAN's HELD/TRIGGER shape). `fired` is resolved by the CALLER. */
export interface ProposalTrigger {
  description: string;
  fired: boolean;
}

/** Verbatim reframe feedback (P25 iii, W1-T111); only explicit --supersedes retracts, never deletes (W1-T194). */
export interface ReframeRecord {
  feedback: string;
  retracted?: boolean;
  input?: InboxInputReference;
  supersedes?: number[];
}

/** W1-T18636: one draft `rmd approve` would not file, and why. Written only by the fleet lane, never by a person's press. */
export interface FilingRefusal {
  /** The fleet lane's fingerprint of the refused draft. */
  draft: string;
  reason: string;
  fragmentYaml: string;
}

/** One ACTIVE (not-yet-ratified) proposal the inbox tiers. */
export interface Proposal {
  /** Source-bound planning conversation. Opening or replying does not request drafting or filing. */
  improvement?: { version: "improvement-thread-v1"; repository: string; instance: string; opportunityId: string; snapshotId: string;
    requestId: string; threadId: string; goalDigest: string; conversationReady: boolean };
  /** Explicit mechanical producer purpose; never backfilled from human wording or verify mode. */
  automaticRetirement?: MechanicalAskPurpose;
  verificationAsk?: { producer: "verify-human-judge-v1" | "machine-filing-judge-v1"; taskId: string; proposalDigest: string };
  /** e.g. "P25" */
  id: string;
  summary: string;
  evidenceAnchors: EvidenceAnchor[];
  /** Present only for a HELD/TRIGGER-shaped proposal (deferred-with-trigger). */
  trigger?: ProposalTrigger;
  /** Ids of OTHER proposals this one conflicts with, when they are also open. */
  conflictsWith?: string[];
  /** Oldest-first reframe history, retained until resolution (P25 iii); empty/absent before any reframe. */
  reframeHistory?: ReframeRecord[];
  /** W1-T18636: the fleet's own last filing of this proposal, refused because of its draft: new input for the next draft. */
  filingRefusal?: FilingRefusal;
  /** W1-T2451: board referent for retirement with empty anchors; absent outside the board-review family. */
  originatingItemId?: string;
  /** W1-T2702: imported policy_proposals provenance and verified pin; only stageBundleProposals sets this. */
  source?: BundleProposalSource;
  /** Keep this ratified proposal in the active registry until its source reconciler retires it. */
  retainAfterRatification?: boolean;
  /** Present only for a structured lifecycle proposal whose materialization is owned by `rmd approve`. */
  lifecycleAction?: SkillLifecycleAction;
  /** W1-T4338: skill-workshop approval writes the staged path/body on its own branch; never re-parses summary. */
  skillFile?: SkillFilePayload;
  skillFileStagedAt?: string;
  skillEval?: SkillEvalRecord;
  /** W1-T13861: the fleet's own eval of the text with this sha256: claimed (running, or stopped with no verdict) or
   *  waiting on a gate. Written only by skill-eval-auto.ts. */
  skillEvalAuto?: SkillEvalAutoRecord;
  skillDraftClose?: { at: string; reason: string; skillSha256: string };
}

/** W1-T13861: one auto-eval state for one stored text. A claim is never released once an attempt was dispatched. */
export interface SkillEvalAutoRecord {
  draftSha256: string;
  state: "claimed" | "waiting";
  /** The eval's run id; present on a claim. */
  runId?: string;
  /** Why the pass waited; present while waiting. */
  reason?: string;
  at: string;
}

export interface SkillEvalRecord {
  draftSha256: string;
  heldOutSetHash: string;
  taskIds: string[];
  verdict: "pass" | "refuse";
  reason: string;
  detail: string;
  delta: number | null;
  measurableTasks: number;
  totalCostUsd: number;
  evaluatedAt: string;
}

// ── BUNDLE-SOURCED POLICY PROPOSALS (W1-T2702) ────────────────────────────────────────────────
// Bundles transfer knowledge, never authority: updateProposalRegistry stages each row; only
// `rmd approve` initiates its policy plan PR for operator review/merge (Rule 15/Law 5).

/** Structural PolicyProposalRow copy avoids a bundle.ts cycle; bundleImportCommand passes rows unchanged. */
export interface BundlePolicyProposalRow {
  path: string;
  origin: string;
  value: unknown;
  bounds?: { min: number; max: number };
  rationale: string;
  rowHash: string;
}

/** Proposal.source provenance; rowHash keys bundlePolicyProposalId to deduplicate unchanged imports. */
export interface BundleProposalSource {
  kind: "bundle";
  sourceRepo: string;
  sourceSha: string;
  /** The `--pin` the importing operator supplied and verified against the bundle file. */
  pin: string;
  rowHash: string;
}

/** Skill retirement: staging cannot write .claude/skills/; only `rmd approve` may materialize it. */
export interface SkillLifecycleAction {
  kind: "skill-retirement";
  skillName: string;
  skillPath: string;
  evidenceFingerprint: string;
}

/** Every skill-workshop draft's proposal id starts with this; `skillDraftProposalId` (skill-workshop.ts) builds them. */
export const SKILL_DRAFT_ID_PREFIX = "skill-draft:";

/** W1-T4338: the skill a skill-workshop draft asks `rmd approve` to write — its directory name and SKILL.md body. */
export interface SkillFilePayload {
  name: string;
  markdown: string;
}

/** Approved repo-relative skill path, or null for an unsafe segment; machine-derived names remain untrusted. */
export function approvedSkillRelPath(name: string): string | null {
  return /^[a-z0-9][a-z0-9-]*$/.test(name) ? `.claude/skills/${name}/SKILL.md` : null;
}

/** Predictable row-hash identity, like {@link understoodRequestProposalId}; callers share the truncation rule. */
export function bundlePolicyProposalId(rowHash: string): string {
  return `bundle-policy:${rowHash.slice(0, 16)}`;
}

/** Summary carries the exporting repo's rationale, value, bounds and origin verbatim for operator ratification. */
function renderBundlePolicyProposalSummary(row: BundlePolicyProposalRow, source: { sourceRepo: string; sourceSha: string }): string {
  const boundsLine = row.bounds ? `\nBounds: [${row.bounds.min}, ${row.bounds.max}]` : "";
  const rationaleLine = row.rationale ? `\nRationale (from the exporting repo): ${row.rationale}` : "";
  return (
    `Ratify imported policy row '${row.path}' from ${source.sourceRepo}@${source.sourceSha.slice(0, 12)}:\n` +
    `Value: ${JSON.stringify(row.value)}\n` +
    `Origin: ${row.origin}${boundsLine}${rationaleLine}\n\n` +
    `Approving this proposal drafts a plan PR that sets 'plan/policy.yaml's '${row.path}' row to this value — ` +
    `plan/policy.yaml itself is untouched until that PR merges.`
  );
}

/** Newly staged ids and unchanged row-hash ids skipped by {@link stageBundleProposals}. */
export interface StageBundleProposalsResult {
  staged: string[];
  alreadyStaged: string[];
}

/**
 * W1-T2702(ii): bundle import stages via updateProposalRegistry, NEVER writes policy files.
 * bundlePolicyProposalId deduplicates row hashes into alreadyStaged; changed rows need fresh ratification.
 */
export function stageBundleProposals(
  registryPath: string,
  rows: BundlePolicyProposalRow[],
  source: Omit<BundleProposalSource, "kind" | "rowHash">,
  opts: UpdateProposalRegistryOpts = {},
): StageBundleProposalsResult {
  const staged: string[] = [];
  const alreadyStaged: string[] = [];
  updateProposalRegistry(
    registryPath,
    (current) => {
      // Registry retries under the lock must not leak a prior attempt's results.
      staged.length = 0;
      alreadyStaged.length = 0;
      const currentIds = new Set(current.map((p) => p.id));
      const additions: Proposal[] = [];
      for (const row of rows) {
        const id = bundlePolicyProposalId(row.rowHash);
        if (currentIds.has(id)) {
          alreadyStaged.push(id);
          continue;
        }
        additions.push({
          id,
          summary: renderBundlePolicyProposalSummary(row, source),
          evidenceAnchors: [],
          source: { kind: "bundle", sourceRepo: source.sourceRepo, sourceSha: source.sourceSha, pin: source.pin, rowHash: row.rowHash },
        });
        staged.push(id);
      }
      if (additions.length === 0) return null; // nothing new — skip the write entirely, never a no-op rewrite
      return [...current, ...additions];
    },
    opts,
  );
  return { staged, alreadyStaged };
}

// ── The understood-request handoff (W1-T2500) ──────────────────────────────────────────────
// interpretReply stops at "understood"; mint only a Proposal for tiering, never file, auto-approve or pace.

/** A fully clarified request and its source thread for {@link proposalFromUnderstoodRequest}. */
export interface UnderstoodRequest {
  /** Source thread; NEVER {@link Proposal.originatingItemId}, which would miswire board-referent retirement. */
  threadId: string;
  /** Quoted VERBATIM in the summary, like feedback-docket.ts's `synthesizeFeedbackDocketProposal`. */
  requestText: string;
}

/** Stable thread identity prevents duplicate proposals on reclassification. */
export function understoodRequestProposalId(threadId: string): string {
  return `thread:${threadId}`;
}

/** Mint only an understood thread's Proposal; clarifying/exhausted threads return undefined and run nothing. */
export function proposalFromUnderstoodRequest(request: UnderstoodRequest, interpretation: InterpretReplyResult): Proposal | undefined {
  if (interpretation.status !== "understood") return undefined;
  return {
    id: understoodRequestProposalId(request.threadId),
    summary: `Understood request from thread ${request.threadId}:\n${request.requestText}`,
    evidenceAnchors: [],
  };
}

// ── Board-review referent retirement (W1-T2451) ────────────────────────────────────────────
// Empty evidenceAnchors cannot drift: check board referents in ONE BATCH per pass, never N calls per tick.

/** Structural `BoardItem` state avoids a cycle with board-review.ts, which imports this module. */
export interface BoardReferentState {
  status: "open" | "merged" | "dead";
  unhandledEscalations?: number;
}

/** Missing ids or failed batch reads never retire proposals: cannot-observe means WAIT (W1-T130). */
export type BoardReferentRead = { kind: "ok"; states: ReadonlyMap<string, BoardReferentState> } | { kind: "unreadable" };

/** Board-review referent resolved: no longer open or escalation handled; kind comes from the proposal id prefix. */
function boardReferentResolved(proposal: Proposal, state: BoardReferentState): boolean {
  if (state.status !== "open") return true;
  return proposal.id.startsWith("board-review:escalation:") && state.unhandledEscalations === 0;
}

type BoardReferentUnverifiedReason = "board-unreadable" | "referent-missing" | "escalation-count-unverified";
type BoardReferentLookup = { kind: "live" } | { kind: "resolved"; referentId: string } | { kind: "unreadable"; reason: BoardReferentUnverifiedReason };

/** W1-T2460: parse legacy board-review:<kind>:<id> at read, never backfill; unknown shapes stay live. */
function deriveLegacyReferent(proposalId: string): string | undefined {
  return /^board-review:(?:stale|escalation):(.+)$/.exec(proposalId)?.[1];
}

/**
 * W1-T3385: read task referents from `proof-debt:<taskId>[:<criterionIndex>]`, `verify-human:<taskId>`,
 * `verify-human-automate:<taskId>` and `machine-judge:<taskId>` only; never guess from run/symbol/hash ids.
 */
export function deriveTaskReferent(proposalId: string): string | undefined {
  const match = /^(?:verify-human|verify-human-automate|machine-judge):([A-Za-z0-9][A-Za-z0-9-]*)$|^proof-debt:([A-Za-z0-9][A-Za-z0-9-]*?)(?::\d+)?$/.exec(proposalId);
  return match?.[1] ?? match?.[2];
}

/**
 * W1-T3511: derive only the strict `proof-debt:<task>:<n>` → `proof-debt:<task>` successor.
 * W1-T3385b consolidated new mints but left predecessors open: measured 2026-09-13, two days later,
 * 22 per-criterion proposals remained against one per-task successor; the inbox grew 139 → 143.
 */
export function supersedingProposalId(proposalId: string): string | undefined {
  return /^(proof-debt:[A-Za-z0-9][A-Za-z0-9-]*):\d+$/.exec(proposalId)?.[1];
}

/** Task merged? undefined means no task/plan entry, never authority to retire. */
function taskReferentMerged(proposal: Proposal, ctx: ReadinessContext): string | undefined {
  const taskId = deriveTaskReferent(proposal.id);
  if (taskId === undefined) return undefined;
  const task = ctx.plan.byId.get(taskId);
  // A task the CURRENT plan does not hold is unreadable, not resolved: a renumbered or
  // still-unfiled id must never be read as "finished".
  if (!task) return undefined;
  return ctx.isMerged(task) ? taskId : undefined;
}

/** Resolve against the shared batch only; proposals with no referent stay live. */
function resolveBoardReferent(proposal: Proposal, read: BoardReferentRead | undefined): BoardReferentLookup {
  const referentId = proposal.originatingItemId ?? deriveLegacyReferent(proposal.id);
  if (!referentId) return { kind: "live" };
  if (!read || read.kind === "unreadable") return { kind: "unreadable", reason: "board-unreadable" };
  const state = read.states.get(referentId);
  if (!state) return { kind: "unreadable", reason: "referent-missing" };
  if (state.status === "open" && proposal.id.startsWith("board-review:escalation:") && state.unhandledEscalations === undefined) {
    return { kind: "unreadable", reason: "escalation-count-unverified" };
  }
  const referentResolved = boardReferentResolved(proposal, state);
  return referentResolved ? { kind: "resolved", referentId } : { kind: "live" };
}

// ── Drafted candidate (the LLM's output — a value from here on, never re-invoked) ─────────

/** Architect fragment + ratification stamp; state-only cache at <config.root>/state/inbox-drafts.json, never committed. */
export interface DraftedCandidate {
  /** Durable identity of the generation actually consumed; never inferred from today's history. */
  completion?: InboxDraftCompletion;
  releaseTaskId?: string;
  proposalId: string;
  /** YAML text of the new task(s), parseable by {@link "./plan.js".loadPlanFromYaml}. */
  fragmentYaml: string;
  /** The MASTER-PLAN.md proposal-list stamp line the approve rung (W1-T111) will use. */
  stampLine: string;
  /** Draft-time anchorFingerprint; invalidates the cached draft when the anchor set changes. */
  anchorFingerprint: string;
}

/** W1-T18636: a draft that would file nothing. It is an answer (nothing is left to file), never something to approve.
 *  The parse decides, as it does in the lint; a fragment that names an id is never parsed here, so a pass stays cheap. */
function draftFilesNoTask(draft: Pick<DraftedCandidate, "fragmentYaml">): boolean {
  if (/\bid["']?\s*:/.test(draft.fragmentYaml)) return false;
  const parsed = safeParseFragment(draft.fragmentYaml, "empty check");
  return !("error" in parsed) && parsed.plan.tasks.length === 0;
}

/** W1-T18636: the same tasks, however the YAML is laid out: a comment, a quote or a moved key is not a new draft. */
function sameFragment(a: string, b: string): boolean {
  try {
    return isDeepStrictEqual(parseYaml(a), parseYaml(b));
  } catch (_err) {
    // Deliberate: a fragment that does not parse is only ever the same as its own text; the lint reports the parse error.
    return a.trim() === b.trim();
  }
}

/** Order-independent draft invalidation key; string composition detects anchor-set changes without crypto. */
export function anchorFingerprint(anchors: EvidenceAnchor[]): string {
  return anchors
    .map((a) => `${a.pattern}::${a.path ?? ""}`)
    .sort()
    .join("|");
}

/** Anchor-set drift, independent of whether individual anchors remain grep-true. */
export function isDraftStale(draft: DraftedCandidate, currentAnchors: EvidenceAnchor[]): boolean {
  return draft.anchorFingerprint !== anchorFingerprint(currentAnchors);
}

// ── The draft rung's "needs a draft" predicate (W1-T192) ──────────────────────────────────
// Shared by `rmd inbox` and the daemon poll rung.

export type DraftExclusionPredicate = "ratified" | "declined" | "referent_resolved" | "trigger" | "evidence_anchors" | "no_conflict";

export interface DraftExclusion {
  predicate: DraftExclusionPredicate;
  detail: string;
}

export type DraftSelectionContext = Pick<
  ReadinessContext,
  "isRatified" | "isDeclined" | "boardReferents" | "grepAnchorTrue" | "openProposalIds" | "retirement"
> & {
  draftLedgerRows?: readonly Record<string, unknown>[];
  onMissingCleanDraft?: (proposalId: string, inputKey: string) => void;
};

function readDraftExclusion(check: () => DraftExclusion | undefined): DraftExclusion | undefined {
  try {
    return check();
  } catch (_err) {
    // An unreadable pre-draft fact is not proof that drafting is wasted.
    return undefined;
  }
}

/** The draft-independent reason a proposal can never render READY. Unreadable facts return
 *  `undefined`, so the daemon spends rather than silently dropping uncertain work. */
export function draftExclusionForProposal(proposal: Proposal, ctx: DraftSelectionContext): DraftExclusion | undefined {
  const ratified = readDraftExclusion(() =>
    ctx.isRatified(proposal.id) ? { predicate: "ratified", detail: `${proposal.id} is already ratified` } : undefined,
  );
  if (ratified) return ratified;

  const declined = readDraftExclusion(() => {
    const reason = ctx.isDeclined?.(proposal.id);
    return reason !== undefined ? { predicate: "declined", detail: reason } : undefined;
  });
  if (declined) return declined;

  const referent = readDraftExclusion(() => {
    const resolved = resolveBoardReferent(proposal, ctx.boardReferents);
    return resolved.kind === "resolved"
      ? { predicate: "referent_resolved", detail: `${proposal.id}'s referent (${resolved.referentId}) has resolved` }
      : undefined;
  });
  if (referent) return referent;

  if (proposal.trigger && !proposal.trigger.fired) {
    return { predicate: "trigger", detail: proposal.trigger.description };
  }

  const driftedAnchor = proposal.evidenceAnchors.find((anchor) => {
    try {
      return !ctx.grepAnchorTrue(anchor);
    } catch (_err) {
      // If the anchor cannot be checked, keep the proposal draftable.
      return false;
    }
  });
  if (driftedAnchor) {
    return { predicate: "evidence_anchors", detail: `evidence-drifted: ${driftedAnchor.description}` };
  }

  const openConflicts = (proposal.conflictsWith ?? []).filter((id) => ctx.openProposalIds.has(id));
  if (openConflicts.length > 0) {
    return { predicate: "no_conflict", detail: `conflict: open proposal(s) ${openConflicts.join(", ")}` };
  }

  return undefined;
}

function draftSelectionRank(proposal: Proposal, drafts: DraftCache): number {
  // W1-T18636: a draft the filing refused waits its turn with the findings never drafted; it takes no slot ahead of them.
  return drafts[proposal.id] && !proposal.filingRefusal ? 0 : 1;
}

function rankDraftSelection(proposals: Proposal[], drafts: DraftCache): Proposal[] {
  return [...proposals].sort((a, b) => draftSelectionRank(a, drafts) - draftSelectionRank(b, drafts) || a.id.localeCompare(b.id));
}

function draftableProposals(proposals: Proposal[], ctx?: DraftSelectionContext): Proposal[] {
  return proposals.filter((p) => {
    if (isAgeOnlyInboxInformation(p)) {
      let informational = true;
      try {
        const retirement = ctx?.retirement?.(p);
        informational = !retirement || !("unknown" in retirement) && retirement.state !== "restored_for_review";
      } catch {
        // Unreadable lifecycle evidence is not authority to suppress a potentially restored human ask.
        informational = false;
      }
      if (informational) return false;
    }
    if (p.lifecycleAction || p.skillFile) return false;
    return !(ctx ? draftExclusionForProposal(p, ctx) : p.trigger && !p.trigger.fired);
  });
}

/** Manual force uses the anchor fingerprint to decide whether an existing draft needs replacement. */
export function proposalsNeedingDraft(proposals: Proposal[], drafts: DraftCache, ctx?: DraftSelectionContext): Proposal[] {
  return draftableProposals(proposals, ctx).filter((p) => {
    const cached = drafts[p.id];
    return !cached || isDraftStale(cached, p.evidenceAnchors);
  });
}

// ── Daemon-side idempotence (W1-T192) ──────────────────────────────────────────────────────
// Clean inputs are retired by ledger receipts. Failed attempts are throttled per lane.

/** The configured drafting lane whose attempts share one idempotence key. */
export interface DraftLaneIdentity {
  leadDeployment: string;
  effort: string;
  escalationDeployment?: string;
  escalationEffort?: string;
}

/** Resolve the draft spawn's synthesis mount/cash row; daemon supplies its install root, callers default to checkout. */
export function resolvedInboxDraftLane(repoDir: string = process.cwd()): DraftLaneIdentity {
  const mounts = loadMounts(mountsPath(repoDir));
  return inboxDraftLaneForMount(mounts.synthesis.inbox_draft, mounts.capabilities);
}

export function inboxDraftLaneForMount(mount: Mount, capabilities: CapabilityLadder | undefined): DraftLaneIdentity {
  const leadDeployment = mount.provider === "cash"
    ? openWeightCandidatesForCapability(
      capabilities,
      openWeightCapabilityForRequestedModel(capabilities, mount.model),
      mount.effort,
    )[0]!
    : mount.model;
  return mount.provider === "cash"
    ? { leadDeployment, effort: mount.effort, escalationDeployment: "sonnet", escalationEffort: "medium" }
    : { leadDeployment, effort: mount.effort };
}

/** W1-T13864: a draft's input: anchor fingerprint, reframe count, (W1-T17170) any CodeQL-Snapshot alert set and
 *  (W1-T18636) the draft a filing refused. */
export function draftInputKey(proposal: Pick<Proposal, "evidenceAnchors" | "reframeHistory" | "filingRefusal"> & { summary?: unknown }): string {
  const refused = proposal.filingRefusal ? `::refused=${proposal.filingRefusal.draft}` : "";
  const base = `${anchorFingerprint(proposal.evidenceAnchors)}::${(proposal.reframeHistory ?? []).length}${refused}`;
  const alerts = codeqlSnapshotAlerts(proposal.summary);
  return alerts === undefined ? base : `${base}::codeql=${createHash("sha256").update(alerts.join(",")).digest("hex").slice(0, 16)}`;
}

function codeqlSnapshotAlerts(summary: unknown): string[] | undefined {
  if (typeof summary !== "string") return undefined;
  const line = summary.split("\n").find((row) => row.startsWith("CodeQL-Snapshot: "));
  if (!line) return undefined;
  try {
    const numbers = (JSON.parse(line.slice("CodeQL-Snapshot: ".length)) as { alertNumbers?: unknown }).alertNumbers;
    return Array.isArray(numbers) && numbers.every((id) => typeof id === "string") ? [...numbers].sort() : undefined;
  } catch (error) {
    void error; // deliberate: an unreadable snapshot leaves the anchor key, exactly as before this change
    return undefined;
  }
}

/**
 * Every draft_input_key that has a lint-clean inbox.drafted row, per proposal. Design item 2 (invariant
 * one-clean-draft-per-input): each clean input stays retired, so a proposal that returns to an input it already had
 * (a retired proposal recreated under its stable id at the same anchors and reframe count) is not drafted again.
 */
export function cleanDraftInputKeys(rows: readonly Record<string, unknown>[]): Map<string, Set<string>> {
  const clean = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row?.step !== "inbox.drafted" || row.lint_clean !== true || typeof row.proposal_id !== "string" ||
      typeof row.draft_input_key !== "string") continue;
    const keys = clean.get(row.proposal_id) ?? new Set<string>();
    keys.add(row.draft_input_key);
    clean.set(row.proposal_id, keys);
  }
  return clean;
}

function draftReceiptRow(row: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof row?.proposal_id !== "string" || typeof row.draft_input_key !== "string") return undefined;
  const identity = { proposal_id: row.proposal_id, draft_input_key: row.draft_input_key };
  if (row.step === "inbox.drafted" && row.lint_clean === true) {
    return { step: row.step, ...identity, lint_clean: true, ...(typeof row.ts === "string" ? { ts: row.ts } : {}) };
  }
  if (row.step === "inbox.draft_cache_missing") return { step: row.step, ...identity };
  return undefined;
}

/**
 * GitHub names a repository case-insensitively, and the daemon keeps `--repo` as typed: `Owner/target` and
 * `owner/target` are one repository, so its receipts are scoped and indexed under one lower-case name.
 */
function receiptRepository(repository: string): string {
  return repository.trim().toLowerCase();
}

function draftReceiptIndexPath(stateDir: string, repository: string): string {
  return join(stateDir, "inbox-draft-receipts", `${encodeURIComponent(receiptRepository(repository))}.json`);
}

function mergeDraftReceiptIndex(path: string, observed: readonly Record<string, unknown>[]) {
  const stored: unknown = JSON.parse(readFileIfExists(path) ?? "[]");
  if (!Array.isArray(stored)) throw new Error(`invalid inbox draft receipt index at ${path}`);
  const index = new Map<string, Record<string, unknown>>();
  for (const row of stored) {
    const receipt = draftReceiptRow(row);
    if (!receipt) throw new Error(`invalid inbox draft receipt at ${path}`);
    index.set(JSON.stringify(receipt), receipt);
  }
  const priorCount = index.size;
  for (const row of observed) {
    const receipt = draftReceiptRow(row);
    if (receipt) index.set(JSON.stringify(receipt), receipt);
  }
  return { rows: [...index.values()], changed: index.size !== priorCount };
}

function retainDraftReceipts(
  stateDir: string,
  repository: string,
  observed: readonly Record<string, unknown>[],
  log: DraftRungDeps["log"],
  registryLocked: boolean,
): Record<string, unknown>[] {
  const path = draftReceiptIndexPath(stateDir, repository);
  const scoped = observed.filter(row => row && (row.repository === undefined ||
    (typeof row.repository === "string" && receiptRepository(row.repository) === receiptRepository(repository))));
  let rows = scoped;
  try {
    const merged = mergeDraftReceiptIndex(path, scoped);
    rows = merged.rows;
    const persist = (latest: typeof merged) => {
      rows = latest.rows;
      if (latest.changed) writeAtomic(path, JSON.stringify(rows), { mode: 0o600 });
    };
    if (merged.changed && registryLocked) persist(merged);
    else if (merged.changed) updateProposalRegistry(join(stateDir, "inbox-proposals.json"), () => {
      persist(mergeDraftReceiptIndex(path, scoped));
      return null;
    });
  } catch (error) {
    log("inbox.draft_history_partial", { unread: [path], repository, error: String(error) });
  }
  return rows;
}

/** Index readable receipts under the registry lock. On index failure, use the receipts already read. */
export function indexInboxDraftReceipts(
  stateDir: string, repository: string, observed: readonly Record<string, unknown>[], log: DraftRungDeps["log"],
): Record<string, unknown>[] {
  return retainDraftReceipts(stateDir, repository, observed, log, false);
}

function draftLaneFingerprint(lane: DraftLaneIdentity): string {
  return JSON.stringify([lane.leadDeployment, lane.effort, lane.escalationDeployment ?? null, lane.escalationEffort ?? null]);
}

/** Failed-attempt identity includes the lead and rescue lanes, so changing lanes allows a retry. */
export function draftAttemptKey(proposal: Proposal, lane: DraftLaneIdentity = resolvedInboxDraftLane()): string {
  return `${draftInputKey(proposal)}::${draftLaneFingerprint(lane)}`;
}

/** Daemon-only last cause per proposal: <config.root>/state/inbox-draft-attempts.json; manual force never reads/writes. */
export interface DraftAttemptCache {
  [proposalId: string]: string;
}

/** Parse attempt cache; missing/malformed means {} (normal before the daemon's first draft). */
export function parseDraftAttemptCache(text: string | undefined): DraftAttemptCache {
  if (!text) return {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([, key]) => typeof key === "string"));
  } catch {
    return {};
  }
}

/**
 * W1-T2561: the MOST proposals one daemon poll may spawn an Architect for.
 *
 * THE INVARIANT. {@link DraftAttemptCache} bounds REPETITION — one attempt per cause — and says nothing about how
 * many DISTINCT proposals may draft at once, which `routeFollowupsToRegistry` (lib/retro.ts) made unbounded. THE
 * TRAP: a headroom gate would have bounded nothing, because the rung is what DRIVES the account to exhaustion while
 * the governor still reads healthy. A CAP DELAYS WORK, NEVER DROPS IT: no key is written for a proposal that was not
 * attempted. PRIMARY CONTROL, not a fallback. DIRECTIVE: keep that upper-case tag here — `KIND_TAG_RE`
 * (test/bound-kind-declared.test.ts) reads this block. Why: docs/forensics/inbox.md.
 */
// W1-T2569 correction: a per-batch SIZE, never a concurrency limit; the "300s poll cadence" this file used to cite
// was wrong.
// Why: the measured batch duration and rung cadence — docs/forensics/inbox.md.
export const DAEMON_DRAFT_BATCH_CAP = 3;

export interface DaemonDraftSelectionOptions {
  leaveOutOperatorOnly?: boolean; // W1-T14312: off unless the production daemon draft rung opts in; `rmd approve` drafts what it leaves out
}

/** Daemon selection compares the full draft input and applies both the clean and failed attempt history. */
export function draftsDueOnDaemon(
  proposals: Proposal[],
  drafts: DraftCache,
  attempts: DraftAttemptCache,
  cap: number = DAEMON_DRAFT_BATCH_CAP,
  ctx?: DraftSelectionContext,
  lane: DraftLaneIdentity = resolvedInboxDraftLane(),
  options: DaemonDraftSelectionOptions = {},
): Proposal[] {
  const clean = cleanDraftInputKeys(ctx?.draftLedgerRows ?? []);
  const candidates = draftableProposals(proposals, ctx).filter((p) => {
    if (options.leaveOutOperatorOnly === true && !fleetExecutionEligible(p)) return false; // the daemon's own ratify gate, not re-derived
    const inputKey = draftInputKey(p);
    const cached = drafts[p.id];
    const completion = cached?.completion;
    const cachedInput = completion?.snapshot?.proposal;
    // W1-T18636: a draft with no task in it that was cached as clean is no draft; its input is due once more.
    const emptyCached = cached !== undefined && draftFilesNoTask(cached) && completion?.lintClean !== false;
    // Legacy drafts carry only anchors (never a CodeQL alert set, W1-T17170, nor a refusal, W1-T18636). A completion read from disk must identify a valid input.
    const hasCurrentDraft = emptyCached ? false : completion === undefined
      ? Boolean(cached && !isDraftStale(cached, p.evidenceAnchors) && codeqlSnapshotAlerts(p.summary) === undefined && !p.filingRefusal)
      : completion?.lintClean === true && cachedInput?.id === p.id &&
        Array.isArray(cachedInput.evidenceAnchors) &&
        cachedInput.evidenceAnchors.every(anchor => typeof anchor?.pattern === "string" &&
          (anchor.path === undefined || typeof anchor.path === "string")) &&
        (cachedInput.reframeHistory === undefined || Array.isArray(cachedInput.reframeHistory)) &&
        draftInputKey(cachedInput) === inputKey;
    if (!emptyCached && clean.get(p.id)?.has(inputKey)) {
      if (!hasCurrentDraft) ctx?.onMissingCleanDraft?.(p.id, inputKey);
      return false;
    }
    return !hasCurrentDraft && attempts[p.id] !== draftAttemptKey(p, lane);
  });
  const due = rankDraftSelection(candidates, drafts);
  return cap > 0 ? due.slice(0, cap) : due;
}

/**
 * W1-T2564 MIGRATION: re-open every attempt key that never produced a draft. Not writing a key for a refusal fixes
 * the write path forward and repairs nothing on disk, because `draftsDueOnDaemon` compares against a routed
 * follow-up's key of literal `::0` and that is false forever.
 */
export function evictRefusalPoisonedKeys(
  attempts: DraftAttemptCache,
  drafts: DraftCache,
  liveProposalIds: ReadonlySet<string>,
  /** W1-T2566 — ids this host has ALREADY re-opened. An EXCLUSION, not a change to the predicate: it makes an id
   *  re-opened at most once ever rather than once per boot. Defaults to empty. */
  alreadyReopened: ReadonlySet<string> = new Set(),
): string[] {
  const freed: string[] = [];
  for (const id of Object.keys(attempts)) {
    if (!liveProposalIds.has(id)) continue;
    if (drafts[id]) continue;
    // W1-T2566: a repeatedly failing proposal never acquires a cached draft, so it satisfies the predicate every boot
    // and a closure flag cannot see across the restart that resets it.
    if (alreadyReopened.has(id)) continue;
    delete attempts[id];
    freed.push(id);
  }
  return freed;
}

/**
 * W1-T2569: merge this batch's results onto the caches AS THEY ARE ON DISK NOW, not onto the snapshot the batch read
 * when it started. THE INVARIANT is independent of the re-entrancy guard: `buildInboxDraftHook` writes `{...drafts,
 * ...mine}` at the bottom of a batch, so any overlap silently drops the earlier writer's work. Precedence is this
 * batch's own results, the fresher observation. Why: the frozen 62-entry cache this closed — docs/forensics/inbox.md.
 */
export function mergeDraftCaches(
  onDisk: { drafts: DraftCache; attempts: DraftAttemptCache },
  mine: { drafts: DraftCache; attempts: DraftAttemptCache },
): { drafts: DraftCache; attempts: DraftAttemptCache } {
  return {
    drafts: { ...onDisk.drafts, ...mine.drafts },
    attempts: { ...onDisk.attempts, ...mine.attempts },
  };
}

/**
 * W1-T2590: `state/inbox-draft-deferred-until.json` — the instant the account itself said its window reopens, after a
 * draft was refused for a usage or session limit. A refusal now writes no attempt key and retries next poll
 * (W1-T2564), which made {@link DAEMON_DRAFT_BATCH_CAP} the only limit on a retry storm during an outage.
 */
export interface DraftDeferralCache {
  /** Epoch ms the provider said its window reopens. */
  deferredUntilMs: number;
  /** The refusal text that produced it — evidence, never re-derived. */
  matched: string;
}

/** Parse a {@link DraftDeferralCache}; `undefined` on missing or malformed input. A corrupt file must never wedge the
 *  rung shut, which is the failure direction that costs the most. */
export function parseDraftDeferralCache(text: string | undefined): DraftDeferralCache | undefined {
  if (!text) return undefined;
  try {
    const raw = JSON.parse(text) as Partial<DraftDeferralCache>;
    if (typeof raw?.deferredUntilMs !== "number" || !Number.isFinite(raw.deferredUntilMs)) return undefined;
    return { deferredUntilMs: raw.deferredUntilMs, matched: typeof raw.matched === "string" ? raw.matched : "" };
  } catch {
    // Fail-soft to nothing, by contract: absent and malformed are ONE answer to every caller, so the parse cause is
    // deliberately not carried out of here.
    return undefined;
  }
}

/** Should this poll's draft batch run, or is the account's stated window still shut? PURE, so the decision is a unit
 *  fixture rather than a clock race, and it returns the remaining wait so the caller can ledger a number.
 *  SELF-LIMITING BY CONSTRUCTION — an INSTANT, not a latch, so the W1-T1067 stranded-marker failure mode has nothing
 *  here to strand. */
export function decideDraftDeferral(
  cache: DraftDeferralCache | undefined,
  nowMs: number,
): { defer: false } | { defer: true; untilMs: number; remainingMs: number; matched: string } {
  if (!cache) return { defer: false };
  if (nowMs >= cache.deferredUntilMs) return { defer: false };
  return {
    defer: true,
    untilMs: cache.deferredUntilMs,
    remainingMs: cache.deferredUntilMs - nowMs,
    matched: cache.matched,
  };
}

/** The deferral a batch's outcomes justify. THE LATEST STATED RESET WINS: the earlier of two would resume into a shut
 *  door. ⚠ A refusal with no stated instant contributes nothing. */
export function deferralFromOutcomes(outcomes: DraftRungOutcome[]): DraftDeferralCache | undefined {
  let best: DraftDeferralCache | undefined;
  for (const o of outcomes) {
    if (o.ok || !o.refused) continue;
    const at = o.refused.resetsAtMs;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    if (!best || at > best.deferredUntilMs) best = { deferredUntilMs: at, matched: o.refused.matched };
  }
  return best;
}

/** `state/inbox-draft-inflight.json` — spawn timestamps for drafts an Architect is running now (W1-T193). Cleared in
 *  a `finally`, so only a crash mid-draft leaves a stale entry. */
export interface DraftInFlightCache {
  [proposalId: string]: string;
}

/** Parse a {@link DraftInFlightCache} JSON blob; `{}` on missing/malformed input (mirrors {@link
 *  parseDraftAttemptCache}'s fail-soft-to-empty discipline). */
export function parseDraftInFlightCache(text: string | undefined): DraftInFlightCache {
  if (!text) return {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    return raw as DraftInFlightCache;
  } catch {
    return {};
  }
}

// ── The readiness predicate (rule 2, policy-as-data) ───────────────────────────────────────

export type FailingPredicate = "drafted" | "deps_merged" | "deps_observable" | "evidence_anchors" | "lint_clean" | "no_conflict";

export interface PredicateFailure {
  predicate: FailingPredicate;
  detail: string;
}

export type InboxState = "ready" | "not_ready" | "deferred_with_trigger" | "ratified" | "drafting" | "retired" | "declined";

export interface InboxClassification {
  /** Display ownership captured once with the producer's thread evidence; never execution permission. */
  displayOwner?: "operator" | "fleet";
  requiresReview?: true;
  retirement?: InboxRetirementView;
  needsTriageReason?: string;
  releaseTaskId?: string;
  proposalId: string;
  state: InboxState;
  /** Empty iff state === "ready". Every failing AND-clause, named — never a bare "not ready". */
  reasons: PredicateFailure[];
  /** Present iff state === "deferred_with_trigger". */
  trigger?: ProposalTrigger;
  /** Present iff a draft exists at all (whether or not it is the reason for not-ready). */
  draftStale?: boolean;
  /** Present iff state === "ready" — the reasoning rides with the recommendation. */
  draft?: DraftedCandidate;
  proposal?: RatificationProvenance;
  /** Present iff this READY item is a structured lifecycle action rather than a drafted task. */
  lifecycleAction?: SkillLifecycleAction;
  /** W1-T4338: present iff this READY item is a skill-workshop draft whose approval writes a skill file. */
  skillFile?: SkillFilePayload;
  skillEval?: SkillEvalRecord;
  skillEvalAuto?: SkillEvalAutoRecord;
  /** Present iff state === "drafting" — when the in-flight Architect worker for this proposal's draft was spawned
   *  (W1-T193's "never renders nothing during a legitimate multi-minute mid-draft window" bar). */
  draftSpawnedAt?: string;
  /** W1-T2451: present iff state === "retired" — why the referent resolved, so an operator sees the finding existed
   *  and why it went moot. Retirement is a state, never a deletion. */
  retiredReason?: string;
  /** W1-T2604: present iff state === "declined" — the operator's own reason, never inferred from the proposal's
   *  prose. Like retirement, a state and never a deletion. */
  declinedReason?: string;
  /** W1-T2451: true iff this proposal's referent could not be read this pass. `state` is otherwise computed as if
   *  referent tracking did not exist — cannot-observe means WAIT (W1-T130). */
  referentUnverified?: boolean;
  referentUnverifiedReason?: BoardReferentUnverifiedReason;
}

export function needsDraftBeforeApprove(proposal: Proposal, classification: InboxClassification): boolean { // Shared by console handoff and terminal approval; other refusals retain their gates.
  return classification.state === "not_ready" && classification.reasons.length > 0 &&
    classification.reasons.every(reason => reason.predicate === "drafted") &&
    !fleetExecutionEligible(proposal) && proposal.improvement === undefined && !proposal.id.startsWith("improvement:") &&
    !proposal.lifecycleAction && !proposal.skillFile &&
    (deriveTaskReferent(proposal.id) === undefined || (proposal.reframeHistory ?? []).some(round => !round.retracted)); // task asks: only reframed
}

export interface ReadinessContext {
  retirement?: (proposal: Proposal) => InboxRetirementView | { unknown: string } | undefined;
  clock?: Clock;
  /** The CURRENT plan (plan/tasks.yaml on main) the drafted tasks would land into — resolves depends_on ids the
   *  fragment cites that already exist. */
  plan: Plan;
  /** Landed-ness resolver — GITHUB-DERIVED (deriveStatus) in the real runner, a plain yaml-status check in fixtures. */
  isMerged: MergedResolver;
  /** Whether one evidence anchor is still grep-true (on main, in the real runner). */
  grepAnchorTrue: (anchor: EvidenceAnchor) => boolean;
  /** Every OTHER proposal id currently open (not yet ratified) — the conflict source. Only `has` is read, so a
   *  caller classifying N proposals can hand every one the SAME registry-wide set behind a self-excluding view
   *  (W1-T4261) instead of copying it N times. */
  openProposalIds: Pick<ReadonlySet<string>, "has">;
  /** True when the ledger already carries `ratify.approved` for this id — checked FIRST and overriding the registry's
   *  copy (W1-T190), which a crash between the two writes can leave stale. */
  isRatified: (proposalId: string) => boolean;
  /** W1-T2604: the reason a `panel.proposal_declined` ledger line records. ⚠ NEVER inferred from the proposal's own
   *  prose — a keyword rule would let a worker retire its own proposal by phrasing. */
  isDeclined?: (proposalId: string) => string | undefined;
  /** A verified task-scoped verify-human release receipt. Absent means no opinion: a missing
   * ledger read never retires an operator ask by assumption. */
  isReleasedHumanTask?: (taskId: string) => boolean;
  /** W1-T3518: does the LAST adoption scan show this proposal's finding is GONE — adopted, retired, or
   *  fixed by a scanner correction? Optional, and absent means NO OPINION, never "gone": a caller that
   *  cannot read the scan's own record must not retire the backlog by forgetting to supply this. */
  adoptionFindingGone?: (proposalId: string) => boolean;
  /** W1-T2451: the ONE batched read of every referent's state this pass. Optional; omitting it makes such a proposal
   *  unreadable rather than live, so a forgetful caller never false-retires one. */
  boardReferents?: BoardReferentRead;
  /** Present iff the daemon's rung currently has an Architect drafting this proposal (W1-T193) — the ISO spawn
   *  timestamp. Derived from {@link DraftInFlightCache}; optional. */
  draftSpawnedAt?: (proposalId: string) => string | undefined;
  /** W1-T510: the readiness predicate's THIRD value for a dependency's landed-ness, since `isMerged` cannot tell
   *  "read, and not merged" from "never actually read". THE INVARIANT: an unobservable id is never folded into
   *  `deps_merged` and surfaces as `deps_observable`. THE POLARITY DOES NOT FLIP — it still keeps the proposal out of
   *  READY (W1-T130). Only what is SAID changes. */
  depsUnobservable?: (taskId: string) => GhFailureReason | undefined;
  /** W1-T4261: reuse of each draft's fragment parse and lint verdict across passes over the SAME plan object — see
   *  {@link FragmentMemo}. Optional; absent recomputes both, exactly as before. */
  fragmentMemo?: FragmentMemo;
  /** W1-T9039: the checkout a draft is judged against; absent means the harness's own. */
  draftRepoFacts?: DraftRepoFacts;
}

/** One drafted fragment as approve's repair leaves it, its parse and (lazily) its blocking lint messages. */
interface FragmentVerdict {
  judged: string;
  parsed: { plan: Plan } | { error: string };
  blocking?: string[];
}

/**
 * W1-T4261: cache parse/lint by fragment, proposal id (used in errors) and plan object identity.
 * Measured on 700 proposals: ~500 ms of ~750 ms recompute, repeated on ledger/registry changes.
 */
export interface FragmentMemo {
  plan?: Plan;
  previous: Map<string, FragmentVerdict>;
  current: Map<string, FragmentVerdict>;
}

export function createFragmentMemo(): FragmentMemo {
  return { previous: new Map(), current: new Map() };
}

/** Start a classification pass: the previous pass's entries stay reachable for this one, older ones are dropped. */
export function beginFragmentPass(memo: FragmentMemo): void {
  memo.previous = memo.current;
  memo.current = new Map();
}

function fragmentVerdict(memo: FragmentMemo | undefined, plan: Plan, fragmentYaml: string, proposalId: string): FragmentVerdict {
  const judge = (): FragmentVerdict => {
    const repaired = repairRatificationFragment(fragmentYaml, proposalId);
    const judged = repaired.ok ? repaired.fragmentYaml : fragmentYaml;
    return { judged, parsed: safeParseFragment(judged, proposalId) };
  };
  if (memo === undefined) return judge();
  if (memo.plan !== plan) {
    memo.plan = plan;
    memo.previous = new Map();
    memo.current = new Map();
  }
  const key = `${proposalId}\u0000${fragmentYaml}`;
  let verdict = memo.current.get(key) ?? memo.previous.get(key);
  if (verdict === undefined) verdict = judge();
  memo.current.set(key, verdict);
  return verdict;
}

/** The ledger's answer to "has this proposal already been ratified?". Re-derived on every read rather than trusted
 *  from a stored flag, so a drifted entry heals with no migration (W1-T190). */
/** Exact task-scoped release receipts (`ratify.approved` rows with `released: "verify-human"`), not a verdict
 * inferred from proposal prose. W1-T14977: every classifyProposal caller reads releases from this one rule. */
export function releasedHumanTaskIds(lines: readonly { step?: unknown; released?: unknown; task_id?: unknown }[]): Set<string> {
  const out = new Set<string>();
  for (const row of lines) {
    if (row.step === "ratify.approved" && row.released === "verify-human" && typeof row.task_id === "string" && row.task_id) out.add(row.task_id);
  }
  return out;
}

/** W1-T14977: the {@link ReadinessContext.isReleasedHumanTask} a CLI caller (`rmd inbox`, `rmd approve`, `rmd status`)
 * builds from the ledger it already read. A release moves a task into the fleet only if the plan allows dispatch, so a
 * held task's old release row does not hide its human ask. Without it the draft-free release would refuse every ask. */
export function releasedHumanTaskPredicate(plan: Plan, lines: readonly { step?: unknown; released?: unknown; task_id?: unknown }[]): (taskId: string) => boolean {
  const released = releasedHumanTaskIds(lines);
  return (taskId) => plan.byId.get(taskId)?.dispatch_hold !== true && released.has(taskId);
}

export function isRatifiedInLedger(ledgerLines: { step?: unknown; task_id?: unknown }[], proposalId: string): boolean {
  return ledgerLines.some((l) => l.step === "ratify.approved" && l.task_id === proposalId);
}

/**
 * W1-T2604/W1-T3407: latest decline/restore wins; decline reasons remain verbatim.
 * Measured 2026-09-11: 16 proposals declined on a source-refuted `proofQueueAudit` claim could
 * only receive another decline explaining the mistake, leaving them declined. Restore makes it reversible.
 */
export function declinedReasonInLedger(
  ledgerLines: { step?: unknown; task_id?: unknown; reason?: unknown }[],
  proposalId: string,
): string | undefined {
  let reason: string | undefined;
  for (const l of ledgerLines) {
    if (l.task_id !== proposalId) continue;
    if (l.step === "panel.proposal_declined") {
      reason = typeof l.reason === "string" ? l.reason : "declined by an operator";
      continue;
    }
    // Restore clears the decline; subsequent explicit declines remain possible.
    if (l.step === "panel.proposal_restored") reason = undefined;
  }
  return reason;
}

/** The steps {@link ledgerProposalVerdicts} reads. */
export const PROPOSAL_VERDICT_STEPS = ["ratify.approved", "panel.proposal_declined", "panel.proposal_restored"] as const;

/**
 * W1-T4261: precompute {@link isRatifiedInLedger}/{@link declinedReasonInLedger} in one ledger pass
 * instead of ~2N walks for N proposals. Preserve row order and latest-wins decline/restore;
 * non-string `task_id` matches nothing in either form.
 */
export function ledgerProposalVerdicts(ledgerLines: { step?: unknown; task_id?: unknown; reason?: unknown }[]): {
  isRatified: (proposalId: string) => boolean;
  isDeclined: (proposalId: string) => string | undefined;
  ratified: ReadonlySet<string>;
  declined: ReadonlyMap<string, string>;
} {
  const ratified = new Set<string>();
  const declined = new Map<string, string>();
  for (const l of ledgerLines) {
    if (typeof l.task_id !== "string") continue;
    if (l.step === "ratify.approved") ratified.add(l.task_id);
    else if (l.step === "panel.proposal_declined") declined.set(l.task_id, typeof l.reason === "string" ? l.reason : "declined by an operator");
    else if (l.step === "panel.proposal_restored") declined.delete(l.task_id);
  }
  return { isRatified: (id) => ratified.has(id), isDeclined: (id) => declined.get(id), ratified, declined };
}

/** W1-T9252: one operator action or fleet outcome, ready for `appendThreadEvent`. */
export interface ThreadEventDraft {
  proposalId: string;
  event: ThreadEvent;
  text: string;
  /** The source row's time (epoch ms), so the event sorts where it happened. */
  ts: number;
  extra?: Pick<ThreadMessageExtra, "input" | "response">;
}

/** The ledger steps {@link threadEventsForRow} reads: a boot backfill filters its union read on these. */
export const THREAD_EVENT_STEPS: readonly string[] = [
  "ratify.reframed", "panel.proposal_declined", "panel.proposal_restored", "ratify.approved",
  "ratify.approve_refused", "ratify.approval_retry_scheduled", "ratify.approval_returned", "approve.shards_written", "inbox.drafted",
  "inbox.gardener_retired", "inbox.gardener_restored", "inbox.gardener_outcome",
];

/** The tasks a shards path names: `plan/tasks.d/W1-T123-slug.yaml` → `W1-T123`. */
function taskIdsOfPaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  const ids = paths.flatMap((path) => (typeof path === "string" ? [/(W\d+-T[A-Za-z0-9]+)/.exec(basename(path))?.[1]] : []));
  return [...new Set(ids.filter((id): id is string => id !== undefined))];
}

/**
 * W1-T9252 — what a ledger row means on an item's thread. PURE: the verb that writes the row, the daemon's
 * live tail and the boot backfill all read a row through here, so they cannot disagree about its key
 * (`run_id|step|ts`) or its text. `proposals` bounds the answer to the proposals the registry holds; absent,
 * a row's own proposal is taken as given and a release has no known targets.
 */
export function threadEventsForRow(
  row: Record<string, unknown>,
  proposals?: ReadonlyArray<Pick<Proposal, "id" | "reframeHistory">>,
): ThreadEventDraft[] {
  const step = typeof row.step === "string" ? row.step : "";
  const ts = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
  if (!Number.isFinite(ts)) return [];
  const key = `${typeof row.run_id === "string" ? row.run_id : ""}|${step}|${row.ts as string}`;
  const known = (id: string) => proposals === undefined || proposals.some((p) => p.id === id);
  const draft = (proposalId: string, kind: ThreadEventKind, text: string, keySuffix = ""): ThreadEventDraft[] =>
    known(proposalId) ? [{ proposalId, event: { kind, key: key + keySuffix }, text, ts }] : [];
  const taskId = typeof row.task_id === "string" ? row.task_id : undefined;
  const clip = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 500) : fallback);
  switch (step) {
    case "inbox.gardener_retired":
    case "inbox.gardener_restored":
    case "inbox.gardener_outcome": {
      const receipt = inboxDismissalReceipt(row.dismissalAuditReceipt);
      if (!receipt || receipt.scope.proposalId !== taskId) return [];
      return draft(taskId!, step === "inbox.gardener_retired" ? "retired" : step === "inbox.gardener_restored" ? "restored" : "retirement_outcome",
        clip(row.reason, "Inbox lifecycle evidence updated."));
    }
    case "ratify.reframed": {
      if (!taskId) return [];
      const entries = draft(taskId, "reframed", clip(row.feedback, "Asked for a different draft."));
      if (typeof row.repository === "string" && typeof row.feedback === "string" && verifiedInboxInput(row.input, { repository: row.repository }, taskId, row.feedback)) {
        for (const entry of entries) { entry.text = row.feedback; entry.extra = { input: row.input }; }
      }
      return entries;
    }
    case "panel.proposal_declined":
      return taskId && row.origin !== "inbox-responder" ? draft(taskId, "declined", clip(row.reason, "Declined.")) : [];
    case "panel.proposal_restored":
      return taskId && row.origin !== "inbox-responder" ? draft(taskId, "restored", clip(row.reason, "Brought back.")) : [];
    case "ratify.approved": {
      if (!taskId) return [];
      if (row.released !== "verify-human") return draft(taskId, "approved", "Approved. The fleet will file it.");
      const targets = (proposals ?? []).map((p) => p.id).filter((id) => {
        const kind = inboxKind(id);
        return (kind === "verify-human" || kind === "machine-judge") && deriveTaskReferent(id) === taskId;
      });
      const machine = row.author_class === "machine";
      return targets.flatMap((id) => [
        ...(machine ? [] : draft(id, "released", `Released ${taskId}.`)),
        ...draft(id, "released_to_fleet", machine ? `The judge cleared ${taskId} for the fleet.` : `${taskId} is released and the fleet can now work on it.`, ":fleet"),
      ]);
    }
    case "ratify.approve_refused":
      return taskId ? draft(taskId, "refused", `The fleet did not file this: ${clip(row.reason, "it is not ready")}`) : [];
    case "ratify.approval_retry_scheduled":
      return taskId ? draft(taskId, "refused", `The fleet could not file this yet and will try again by itself: ${clip(row.reason, "the run gave no reason")}`) : [];
    case "ratify.approval_returned":
      return taskId ? draft(taskId, "refused", `Your approval was not used, so this needs your decision again: ${clip(row.reason, "the draft was refused")}`) : [];
    case "approve.shards_written": {
      const ids = [...(typeof row.proposal_id === "string" ? [row.proposal_id] : []), ...(Array.isArray(row.proposal_ids) ? row.proposal_ids.filter((id): id is string => typeof id === "string") : [])];
      const filed = taskIdsOfPaths(row.paths);
      return ids.flatMap((id) => draft(id, "task_filed", filed.length > 0 ? `Filed ${filed.join(", ")} for the fleet.` : "Filed the drafted task for the fleet."));
    }
    case "inbox.drafted": {
      const id = typeof row.proposal_id === "string" ? row.proposal_id : undefined;
      const proposal = proposals?.find(p => p.id === id);
      if (!id || !proposal || row.lint_clean === false || row.cache_adopted !== true || typeof row.repository !== "string" ||
        typeof row.completion_id !== "string" || !row.completion_id || !Array.isArray(row.consumed_inputs) || !row.consumed_inputs.length) return [];
      const scope = { repository: row.repository };
      const inputs = row.consumed_inputs;
      if (new Set(inputs.map(input => input?.id)).size !== inputs.length || !inputs.every(input =>
        verifiedInboxInput(input, scope, id) && proposal.reframeHistory?.some(round =>
          verifiedInboxInput(round.input, scope, id, round.feedback) && round.input.id === input.id && round.input.contentSha256 === input.contentSha256))) return [];
      return draft(id, "redrafted", "Completed a draft for the recorded direction.").map(entry => ({ ...entry,
        extra: { response: { id: row.completion_id as string, repository: scope.repository, proposalId: id,
          threadId: inputs[0].threadId, inputs, outcome: "completed" as const } } }));
    }
    default:
      return [];
  }
}

/** Write one row's thread events; a store failure is reported through `log`, never thrown — the ledger row stays the record. */
export function recordRowThreadEvents(
  row: Record<string, unknown>,
  proposals: ReadonlyArray<Pick<Proposal, "id" | "reframeHistory">> | undefined,
  store: ThreadStoreDeps,
  log?: (step: string, extra: Record<string, unknown>) => void,
): number {
  let appended = 0;
  for (const draft of threadEventsForRow(row, proposals)) {
    try {
      if (appendThreadEvent(draft.proposalId, draft.event, draft.text, store, draft.ts, draft.extra) === "appended") appended += 1;
    } catch (error) {
      log?.("inbox.thread_event_failed", { proposal_id: draft.proposalId, kind: draft.event.kind, error: String((error as Error)?.message ?? error) });
    }
  }
  return appended;
}

/** An operator's decline, or its reversal — the two verdicts that record a row and file nothing. */
export type ProposalVerdictKind = "decline" | "restore";

/** Why a decline or restore was refused, in the HTTP status the serve route answers with. */
export type ProposalVerdictOutcome = { ok: true } | { ok: false; status: 404 | 409; error: string; detail: string };

/**
 * THE ONE DECISION behind `POST /v1/inbox/decline`, `POST /v1/inbox/restore`, `rmd decline` and `rmd restore`. Each
 * caller classifies the proposal its own way and hands the result here, so the refusals and the ledger row cannot
 * drift between the console and the terminal. `record` writes the row and is called only when nothing refused.
 */
export function applyProposalVerdict(
  kind: ProposalVerdictKind,
  input: { proposalId: string; reason: string },
  found: { exists: boolean; classification?: InboxClassification },
  record: (step: string, proposalId: string, reason: string) => void,
): ProposalVerdictOutcome {
  const { proposalId } = input;
  if (!found.exists) return { ok: false, status: 404, error: "not_found", detail: `no active proposal "${proposalId}"` };
  const state = found.classification?.state;
  if (state === "ratified") {
    const act = kind === "decline" ? "declining now" : "restoring it";
    return {
      ok: false,
      status: 409,
      error: "already_ratified",
      detail: `${proposalId} is already RATIFIED — ${act} cannot un-file the task it already produced`,
    };
  }
  if (kind === "decline" && state === "declined") {
    const why = found.classification?.declinedReason ?? "no reason recorded";
    return { ok: false, status: 409, error: "already_declined", detail: `${proposalId} was already declined (${why})` };
  }
  if (kind === "restore" && state !== "declined") {
    return {
      ok: false,
      status: 409,
      error: "not_declined",
      detail: `${proposalId} is not declined (state: ${state ?? "unknown"}) — there is nothing to restore`,
    };
  }
  record(kind === "decline" ? "panel.proposal_declined" : "panel.proposal_restored", proposalId, input.reason);
  return { ok: true };
}

/**
 * THE ONE PLACE an approve run's `run_id` becomes a GIT REF NAME (and a worktree directory name). Sanitising happens
 * HERE and NEVER on the proposal id, which is a registry key and a `task_id` on every ledger row the proposal wrote,
 * so rewriting it would orphan both.
 */
export function approveRunBranch(runId: string): string {
  const slug = runId
    // Whitelist. Every byte git forbids in a ref (space, control chars, and ~^:?*[\ ) plus "/" and "@" falls outside
    // it, so one rule covers them all rather than a list that can rot.
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/\.{2,}/g, "-") // git forbids ".." anywhere in a ref name
    .replace(/-{2,}/g, "-") // collapse runs, so the appended digest's own "-" stays a boundary
    .replace(/^[-.]+|[-.]+$/g, ""); // no leading "-"/"." and no trailing "." for git's own rules
  // The digest closes the ".lock" tail rule too: the ref can never END in ".lock" with 12 hex characters after it.
  const digest = createHash("sha256").update(runId).digest("hex").slice(0, 12);
  return `run-${slug || "approve"}-${digest}`;
}

/** W1-T903: the branch a PRIOR `rmd approve` run would have pushed, derived purely from ledger evidence — run ids are
 *  `APPROVE-<proposalId>-<ms>` and the gateway pushes `run-<run_id>`. EVIDENCE ONLY: confirming it was pushed is the
 *  caller's job. Taking the most recent match is safe, because this is reachable only when the ledger lacks
 *  `ratify.approved`. */
export function priorApproveRunBranch(ledgerLines: { run_id?: unknown; task_id?: unknown }[], proposalId: string): string | undefined {
  const prefix = `APPROVE-${proposalId}-`;
  let best: string | undefined;
  for (const line of ledgerLines) {
    const runId = line.run_id;
    if (typeof runId !== "string" || line.task_id !== proposalId) continue;
    if (!runId.startsWith(prefix)) continue;
    if (!/^\d+$/.test(runId.slice(prefix.length))) continue;
    if (best === undefined || runId > best) best = runId;
  }
  return best === undefined ? undefined : approveRunBranch(best);
}

/** W1-T4437: the branch/PR of the MOST RECENT `ratify.approved` row in the ledger — evidence only,
 *  of a PRIOR approve run's own filing, from ANY proposal (this is the candidate to JOIN, not to
 *  resume: {@link priorApproveRunBranch} above stays the one-proposal-only resume lookup). Ledger
 *  lines are append-ordered, so the last matching row wins over an earlier one whose PR has since
 *  merged and been superseded by a fresh pass. Confirming the PR is STILL OPEN and not already
 *  queued to merge is the caller's job — a live GitHub read, never derivable from the ledger alone. */
export function mostRecentApprovePr(
  ledgerLines: { step?: unknown; branch?: unknown; pr_url?: unknown; pr_number?: unknown; actor_pid?: unknown; host?: unknown }[],
): ApprovePrCandidate | undefined {
  let best: ApprovePrCandidate | undefined;
  for (const line of ledgerLines) {
    if (line.step !== "ratify.approved") continue;
    if (typeof line.branch !== "string" || typeof line.pr_url !== "string") continue;
    best = {
      branch: line.branch,
      prUrl: line.pr_url,
      prNumber: typeof line.pr_number === "number" ? line.pr_number : undefined,
      ...(typeof line.actor_pid === "number" ? { actorPid: line.actor_pid } : {}), // W1-T9161: appendLedger's own stamps
      ...(typeof line.host === "string" ? { host: line.host } : {}),
    };
  }
  return best;
}

export interface ApprovePrCandidate { // W1-T9161: the PR, and the approve process whose row named it
  branch: string;
  prUrl: string;
  prNumber?: number;
  actorPid?: number;
  host?: string;
}

const DRAFT_UNCHANGED = "draft-refused-unchanged";
const EMPTY_DRAFT = "[draft-empty] the draft holds no task, so there is nothing to file";

/** Parse a fragment's tasks WITHOUT requiring every `depends_on` to resolve inside it — {@link unmetOutsideDeps}
 *  checks that separately. A schema problem is draft-unclean, not a crash. */
function safeParseFragment(fragmentYaml: string, proposalId: string): { plan: Plan } | { error: string } {
  try {
    const tasks = parseTasksFromYaml(fragmentYaml, `inbox draft ${proposalId}`);
    return { plan: { tasks, byId: new Map(tasks.map((t) => [t.id, t])) } };
  } catch (e) {
    return { error: e instanceof PlanError ? e.message : String(e) };
  }
}

/** Merge a drafted fragment's tasks into the base plan — later (fragment) entries win, so a fragment task with the
 *  same id as an existing one shadows it for dep resolution. */
function mergedPlan(base: Plan, fragment: Plan): Plan {
  const byId = new Map(base.byId);
  for (const t of fragment.tasks) byId.set(t.id, t);
  return { tasks: [...byId.values()], byId };
}

/** One dependency `unmetOutsideDeps` found INDETERMINATE rather than genuinely unmerged — `pair` mirrors the plain
 *  `task->dep` shape the `deps_merged` predicate's own list uses. */
interface UnobservableDep {
  pair: string;
  depId: string;
  reason: GhFailureReason;
}

/** Dependency ids a fragment names OUTSIDE itself that are not yet merged; a SIBLING dep is exempt, since both land
 *  in one plan PR. W1-T510: an INDETERMINATE read reports the same `false` as a genuinely unmerged dep, so any dep
 *  `depsUnobservable` names is split into `unobservable`, NEVER `unmet` — never claim "not merged" about a dependency
 *  nobody read. */
function unmetOutsideDeps(
  basePlan: Plan,
  fragmentPlan: Plan,
  isMerged: MergedResolver,
  depsUnobservable?: (taskId: string) => GhFailureReason | undefined,
): { unmet: string[]; unobservable: UnobservableDep[] } {
  const fragmentIds = new Set(fragmentPlan.tasks.map((t) => t.id));
  const merged = mergedPlan(basePlan, fragmentPlan);
  const pending = fragmentPlan.tasks.flatMap((task) => unmetDependencies(merged, task, isMerged)
    .filter((dep) => !fragmentIds.has(dep))
    .map((depId) => ({ pair: `${task.id}->${depId}`, depId })));
  return splitUnobservableDeps(pending, depsUnobservable);
}

function splitUnobservableDeps(
  pending: readonly { pair: string; depId: string }[],
  depsUnobservable?: (taskId: string) => GhFailureReason | undefined,
): { unmet: string[]; unobservable: UnobservableDep[] } {
  const unmet: string[] = [];
  const unobservable: UnobservableDep[] = [];
  for (const { pair, depId } of pending) {
    const reason = depsUnobservable?.(depId);
    if (reason) unobservable.push({ pair, depId, reason });
    else unmet.push(pair);
  }
  return { unmet, unobservable };
}

function dependencyReasons({ unmet, unobservable }: { unmet: string[]; unobservable: UnobservableDep[] }): PredicateFailure[] {
  const reasons: PredicateFailure[] = [];
  if (unmet.length > 0) {
    reasons.push({ predicate: "deps_merged", detail: `dep-unmet: ${unmet.join(", ")} not merged` });
  }
  // W1-T510: an unobservable dep is never folded into `dep-unmet` — it names the classified reason instead of
  // accusing an unread dependency. Still an AND-clause failure, just an honest one.
  if (unobservable.length > 0) {
    const detail = unobservable.map((u) => `${u.depId} (${u.reason})`).join(", ");
    reasons.push({
      predicate: "deps_observable",
      detail: `deps-unobservable: ${detail} — GitHub could not be read, this is not a claim that it is unmerged`,
    });
  }
  return reasons;
}

/** W1-T15717: a parked task's release waits on its direct `depends_on`, the same check dispatch admission applies. */
function parkedDependencyReasons(task: Task | undefined, ctx: ReadinessContext): PredicateFailure[] {
  if (!task) return [];
  const pending = unmetDependencies(ctx.plan, task, ctx.isMerged).map((depId) => ({ pair: `${task.id}->${depId}`, depId }));
  return dependencyReasons(splitUnobservableDeps(pending, ctx.depsUnobservable));
}

export function blockingLintMessages(
  basePlan: Plan,
  fragmentPlan: Plan,
  // INJECTABLE so a test can assert WHAT THIS CALLER ASKS FOR, not merely that `lintPlan` can
  // narrow when asked. A previous fix in this repo narrowed a predicate correctly and left its one
  // caller still invoking the wide form (#5816); the saving lives entirely in the argument below.
  lint: typeof lintPlan = lintPlan,
  facts?: DraftRepoFacts,
): string[] {
  const merged = mergedPlan(basePlan, fragmentPlan);
  // LINT ONLY WHAT IS READ BACK. The loop below reads `results` for the FRAGMENT's tasks and
  // nothing else, but this asked for every task in the merged plan — 1,849 of them on the live
  // fleet — and discarded all but one or two. `classifyProposal` calls this once per proposal, so
  // GET /v1/inbox ran ~783,000 task lints per request, synchronously, on the daemon's only thread.
  const fragmentIds = new Set(fragmentPlan.tasks.map((t) => t.id));
  const filingOpts = facts ? draftFilingLintOptions(facts) : {};
  // W1-T14310: the declaration is asked of a task exactly as the plan PR preflight asks it (run-task.ts lintPlanCommand):
  // one new, re-authored against its base-plan twin, or already declaring. A shadowed base task left as it was is not.
  const results = lint(merged, (task) => ({
    ...filingOpts,
    requireDesignInvariantDeclaration: designContractChanged(basePlan.byId.get(task.id), task) || declaresDesignInvariant(task),
  }), fragmentIds);
  const out: string[] = [];
  for (const task of fragmentPlan.tasks) {
    for (const v of draftMissingPathViolations(task, facts ?? HARNESS_FACTS)) out.push(`${task.id}: [${v.check}] ${v.message}`);
    const baseTask = basePlan.tasks.find((t) => t.id === task.id);
    const violations = filingBlockers(
      results.get(task.id)?.violations ?? [],
      baseTask ? lintTask(baseTask).violations : undefined,
      baseTask === undefined,
    );
    if (baseTask === undefined) violations.push(...planGateProofViolations(task)); // W1-T18828
    for (const v of violations) out.push(`${task.id}: [${v.check}] ${v.message}`);
  }
  return out;
}

/**
 * The violations `rmd lint-plan --base` BLOCKS on a drafted task once it lands as a plan-only shard.
 * W1-T3814 promotes shared-proof, call-site and proof-scope from warn to block on a new or newly
 * warned shard, but this module's two readers (the draft rung's self-lint and the readiness check)
 * kept only `severity === "block"` from a plain lint, so a draft CI was certain to refuse read as
 * READY. MEASURED 2026-09-23: 10 of 15 ratify PRs opened in one batch were refused on exactly this.
 */
export function filingBlockers(
  violations: readonly LintViolation[],
  base: readonly LintViolation[] | undefined,
  newlyAdded: boolean,
): DraftLintViolation[] {
  return promoteIntroducedPlanOnlyDiagnostics(violations, base, newlyAdded).filter((v) => v.severity === "block");
}

/** W1-T8828: the model supplies a summary; the harness owns the stamp's identity, date and task list. */
export function composeStampLine(
  proposalId: string,
  label: string,
  fragmentIds: readonly string[],
  clock: Clock = systemClock,
): string {
  const summary = (/\(([^()]*)\)/.exec(label)?.[1] ?? label)
    .replace(/->[^\r\n]*/g, " ")
    .replaceAll(proposalId, " ")
    .replace(/\b[A-Za-z][A-Za-z0-9-]*:[A-Za-z0-9#_-]+\b/g, " ")
    .replace(/\b(?:W\d+-T\d+[A-Za-z0-9-]*|NEW-\d+|P\d+)\b/gi, " ")
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/gi, " ")
    .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g, " ")
    .replace(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b/gi, " ")
    .replace(/\b\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{4}\b/gi, " ")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[ap]m|Z|[+-]\d{2}:?\d{2})?/gi, " ")
    .replace(/\bratified\b/gi, " ")
    .replace(/[()\r\n\t]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.;:/–—-]+|[\s,.;:/–—-]+$/g, "")
    .slice(0, 120).trim();
  const kind = proposalId.includes(":") ? proposalId.split(":")[0] : "proposal";
  return `- ${proposalId} (${summary || kind}) — RATIFIED ${clock.date().toISOString().slice(0, 10)} -> ${fragmentIds.join(", ")}.`;
}

/** Guard the harness-composed stamp before the operator approves the line shown in the inbox. */
export function stampLineViolations(proposalId: string, stampLine: string, fragmentIds: readonly string[]): DraftLintViolation[] {
  const out: DraftLintViolation[] = [];
  if (!stampLine.startsWith(`- ${proposalId} (`)) {
    out.push({
      check: "draft-stamp",
      severity: "block",
      message: `the STAMP line must open with "- ${proposalId} (": it names the proposal being ratified, never another P-number. Got ${JSON.stringify(stampLine.slice(0, 80))}`,
    });
  }
  const listed = /->\s*([A-Za-z0-9-]+(?:\s*[/,]\s*[A-Za-z0-9-]+)*)/.exec(stampLine)?.[1].split(/[/,]/).map((id) => id.trim()) ?? [];
  const named = [...new Set(listed)].sort();
  const filed = [...new Set(fragmentIds)].sort();
  if (named.join("/") !== filed.join("/")) {
    out.push({
      check: "draft-stamp",
      severity: "block",
      message: `the STAMP line's "-> <ids>" list must name exactly this fragment's tasks (${filed.join("/")}); it names ${named.join("/") || "none"}`,
    });
  }
  return out;
}

/** W1-T13693: the other ask a parked task can hold, `verify-human:<id>` for `machine-judge:<id>` and back. */
export function parkedTaskTwinAsk(proposalId: string): string | undefined {
  const match = /^(verify-human|machine-judge):([A-Za-z0-9][A-Za-z0-9-]*)$/.exec(proposalId);
  if (!match) return undefined;
  return `${match[1] === "verify-human" ? "machine-judge" : "verify-human"}:${match[2]}`;
}

/** The PURE readiness predicate. Trigger-deferral is checked first and unconditionally: an unfired trigger means
 *  DEFERRED_WITH_TRIGGER whatever the other clauses say (the dead-consumer discipline). Every other branch collects
 *  EVERY failing predicate, never the first. */
export function classifyProposal(
  proposal: Proposal,
  draft: DraftedCandidate | undefined,
  ctx: ReadinessContext,
): InboxClassification {
  // W1-T190: the ledger's ratify.approved receipt is checked FIRST and overrides every predicate below. This heals an
  // existing drifted entry, because it never trusts a stored flag at all.
  if (ctx.isRatified(proposal.id)) {
    return { proposalId: proposal.id, state: "ratified", reasons: [] };
  }
  // W1-T13693: verify-human:<id> and machine-judge:<id> ask one question, so a ratified twin settles this ask too.
  // The ratified twin is pruned from the registry, which once let this ask resurface on its own (W1-T12032).
  const twin = parkedTaskTwinAsk(proposal.id);
  if (twin !== undefined && ctx.isRatified(twin)) {
    return { proposalId: proposal.id, state: "ratified", reasons: [] };
  }
  // W1-T2604: an operator's decline is checked next and overrides everything below. It is recorded ONCE by an
  // explicit operator act, never inferred here from prose a worker wrote.
  const declinedReason = ctx.isDeclined?.(proposal.id);
  if (declinedReason !== undefined) {
    return { proposalId: proposal.id, state: "declined", reasons: [], declinedReason };
  }
  const taskIdForProtection = deriveTaskReferent(proposal.id) ?? mechanicalAskPurpose(proposal)?.taskId;
  const held = taskIdForProtection === "W1-T216" || (taskIdForProtection && ctx.plan.byId.get(taskIdForProtection)?.dispatch_hold === true);
  const purpose = mechanicalAskPurpose(proposal), purposeTask = purpose && ctx.plan.byId.get(purpose.taskId);
  if (proposal.automaticRetirement && !purpose || purpose && (!purposeTask || purpose.taskDigest !== inboxMechanicalTaskDigest(purposeTask)))
    return { proposalId: proposal.id, state: "not_ready", reasons: [{ predicate: "lint_clean", detail: "needs-triage: mechanical producer task facts changed" }], needsTriageReason: "Mechanical purpose no longer matches current task ownership or criteria" };
  const lifecycle = ctx.retirement?.(proposal);
  // W1-T13480: a hold left on a finished task's record keeps nothing open once that record closed the ask.
  const finished = lifecycle !== undefined && !("unknown" in lifecycle) && lifecycle.state === "retired" && lifecycle.finishedByRecord === true;
  if (held && !finished) return { proposalId: proposal.id, state: "not_ready", reasons: [{ predicate: "lint_clean", detail: "needs-triage: current task dispatch hold requires operator review" }], needsTriageReason: "Current security or dispatch hold preserves this ask for operator review" };

  if (lifecycle) {
    if ("unknown" in lifecycle) return { proposalId: proposal.id, state: "not_ready", reasons: [{ predicate: "lint_clean", detail: "needs-triage: lifecycle evidence unavailable" }], needsTriageReason: lifecycle.unknown,
      ...(isAgeOnlyInboxInformation(proposal) ? { requiresReview: true as const } : {}) };
    if (lifecycle.state === "retired" && lifecycle.proofKind === "merged-task" &&
      (!lifecycle.scope.taskId || !ctx.plan.byId.has(lifecycle.scope.taskId) || ctx.depsUnobservable?.(lifecycle.scope.taskId) !== undefined || !ctx.isMerged(ctx.plan.byId.get(lifecycle.scope.taskId)!))) {
      return { proposalId: proposal.id, state: "not_ready", reasons: [{ predicate: "deps_observable", detail: "needs-triage: current merge credit no longer confirms the retirement" }],
        needsTriageReason: "The retained retirement is history; current source no longer confirms its proof", retirement: { ...lifecycle, state: "restored_for_review" } };
    }
    if (lifecycle.state === "retired") return { proposalId: proposal.id, state: "retired", reasons: [], retiredReason: lifecycle.reason, retirement: lifecycle };
    return { proposalId: proposal.id, state: "not_ready", reasons: [{ predicate: "lint_clean", detail: "needs-triage: restored ask requires operator review" }], needsTriageReason: lifecycle.reason, retirement: lifecycle };
  }
  // A release moves this parked task to the fleet BEFORE it merges, so its ask (a machine-judge ask
  // requests exactly this `rmd approve <task>`) is now history. Never apply this to another proposal
  // kind (proof-debt, verify-human-automate) or to an id the current plan does not hold.
  const releasedTaskId = /^(?:verify-human|machine-judge):([A-Za-z0-9][A-Za-z0-9-]*)$/.exec(proposal.id)?.[1];
  const verifiedFamily = proposal.verificationAsk?.producer === "verify-human-judge-v1" ? `verify-human:${releasedTaskId}`
    : proposal.verificationAsk?.producer === "machine-filing-judge-v1" ? `machine-judge:${releasedTaskId}` : undefined;
  const typedRelease = releasedTaskId !== undefined && proposal.verificationAsk !== undefined && proposal.verificationAsk.taskId === releasedTaskId &&
    proposal.verificationAsk.proposalDigest === inboxMechanicalProposalDigest(proposal) && proposal.id === verifiedFamily;
  // W1-T14976 (operator ruling 2026-11-26 15:10Z): an UNTYPED ask, filed before stampVerificationAsk shipped
  // (#12507, 2026-10-17), asked for this same release, so the task's verified release receipt answers it too.
  // A typed ask whose stamp no longer matches stays open, and a held task's receipt answers nothing.
  const untypedRelease = proposal.verificationAsk === undefined && !proposal.automaticRetirement;
  if (!held && releasedTaskId && (typedRelease || untypedRelease) && ctx.plan.byId.has(releasedTaskId) && ctx.isReleasedHumanTask?.(releasedTaskId) === true) {
    return {
      proposalId: proposal.id,
      state: "retired",
      reasons: [],
      retiredReason: `${proposal.id}'s task ${releasedTaskId} was released to the fleet; its prior operator ask remains in history`,
    };
  }
  const currentTaskReferent = taskIdForProtection ? ctx.plan.byId.get(taskIdForProtection) : undefined;
  if (currentTaskReferent && ((currentTaskReferent.status === "blocked" && currentTaskReferent.retirement) ||
    ctx.depsUnobservable?.(currentTaskReferent.id) === undefined && ctx.isMerged(currentTaskReferent)))
    return { proposalId: proposal.id, state: "not_ready", reasons: [{ predicate: "lint_clean", detail: "needs-triage: terminal task facts require an exact reversible ask receipt" }], needsTriageReason: "A task's terminal state alone does not answer an unqualified operator ask; source revalidation is required" };
  // Typed mechanical asks retire through the reversible journal. Untyped human asks never gain
  // terminal authority from their ID, changed verification mode, or a related task's merge; the
  // only exception is their own task's verified release receipt above (W1-T14976).
  const automaticTerminal = !held && !proposal.automaticRetirement && !taskIdForProtection;
  // W1-T2451: RESOLVED is a terminal override — such a proposal has no live referent to be ABOUT. UNREADABLE never
  // short-circuits: it only sets a flag, so a failed read never blocks a READY.
  const referent = resolveBoardReferent(proposal, ctx.boardReferents);
  if (automaticTerminal && referent.kind === "resolved" && proposal.id.startsWith("board-review:")) {
    return {
      proposalId: proposal.id,
      state: "retired",
      reasons: [],
      retiredReason:
        `${proposal.id}'s referent (${referent.referentId}) has resolved — merged, dead, or its ` +
        `escalation handled — so this proposal can never render READY again; it stays in the registry ` +
        `as a record of the finding, never deleted`,
    };
  }
  // W1-T3518: the same terminal override, for an ADOPTION proposal whose finding the current scan no
  // longer reports. Third sibling, same reason they sit together.
  if (automaticTerminal && proposal.id.startsWith("adoption:") && ctx.adoptionFindingGone?.(proposal.id) === true) {
    return {
      proposalId: proposal.id,
      state: "retired",
      reasons: [],
      retiredReason:
        `${proposal.id}'s finding is no longer reported by the adoption scan — the mechanism has an ` +
        `adopter, was retired, or the scan itself was corrected. 15 of 108 open adoption proposals were ` +
        `in this state on 2026-09-13, most minted while the scan could not yet see scripts/ as an ` +
        `invoker surface (W1-T3383 fixed the scan and nothing told the backlog). Re-derived from ` +
        `state/adoption-latest.json every pass, so a finding that returns un-retires this proposal`,
    };
  }
  // W1-T3385: the same terminal override, for a proposal whose referent is a PLAN TASK rather than a
  // board item. Checked HERE, beside its sibling, so both resolutions read together and neither can
  // be reached only through the draft rung — these proposals already HAVE drafts.
  const successor = supersedingProposalId(proposal.id);
  if (automaticTerminal && successor !== undefined && ctx.openProposalIds.has(successor) && ctx.isDeclined?.(successor) === undefined) {
    return {
      proposalId: proposal.id,
      state: "retired",
      reasons: [],
      retiredReason:
        `${proposal.id} is superseded by ${successor}, which carries every criterion of that task as ` +
        `its own evidence anchor (W1-T3385b). The finding is not dropped — it moved to the one ask an ` +
        `operator actually decides in; this row stays in the registry as a record, never deleted`,
    };
  }
  const taskAskId = deriveTaskReferent(proposal.id);
  const taskAsk = taskAskId ? ctx.plan.byId.get(taskAskId) : undefined;
  if (automaticTerminal && taskAsk?.status === "blocked" && taskAsk.retirement) {
    return {
      proposalId: proposal.id,
      state: "retired",
      reasons: [],
      retiredReason: `${proposal.id}'s task ${taskAskId} was explicitly ${taskAsk.retirement} in the plan; its prior operator ask remains in history`,
    };
  }
  // A risk-judge escalation is not cleared by verify: auto alone: only the exact
  // task's explicit retirement or authoritative merge credit resolves that ask.
  const mergedTaskReferent = taskReferentMerged(proposal, ctx);
  if (automaticTerminal && mergedTaskReferent !== undefined) {
    return {
      proposalId: proposal.id,
      state: "retired",
      reasons: [],
      retiredReason:
        `${proposal.id}'s task ${mergedTaskReferent} has merged, so this proposal is about finished ` +
        `work and can never render READY again; it stays in the registry as a record of the finding, ` +
        `never deleted`,
    };
  }
  const referentUnverified = referent.kind === "unreadable"
    ? { referentUnverified: true as const, referentUnverifiedReason: referent.reason }
    : {};
  // W1-T193: an Architect currently drafting is checked before the ordinary predicates, since a proposal mid-draft
  // for minutes must never render "not ready" — indistinguishable from broken.
  const draftSpawnedAt = ctx.draftSpawnedAt?.(proposal.id);
  if (draftSpawnedAt) {
    return { proposalId: proposal.id, state: "drafting", reasons: [], draftSpawnedAt, ...referentUnverified };
  }
  if (proposal.trigger && !proposal.trigger.fired) {
    return {
      proposalId: proposal.id,
      state: "deferred_with_trigger",
      // No AND-clause reasons: the trigger gate is checked BEFORE those four and short-circuits. {@link
      // ProposalTrigger} names the unfired condition, which is the whole reason.
      reasons: [],
      trigger: proposal.trigger,
      ...referentUnverified,
    };
  }

  if (proposal.lifecycleAction) {
    return {
      proposalId: proposal.id,
      state: "ready",
      reasons: [],
      lifecycleAction: proposal.lifecycleAction,
      ...referentUnverified,
    };
  }
  // W1-T4338: a skill draft needs no Architect-drafted task — the staged SKILL.md IS the artifact approval writes.
  if (proposal.skillFile) {
    return { proposalId: proposal.id, state: "ready", reasons: [], skillFile: proposal.skillFile,
      ...(proposal.skillEval ? { skillEval: proposal.skillEval } : {}),
      ...(proposal.skillEvalAuto ? { skillEvalAuto: proposal.skillEvalAuto } : {}), ...referentUnverified };
  }

  const reasons: PredicateFailure[] = [];

  if (!draft) {
    // W1-T14977 (operator ruling 2026-11-26 15:10Z): a parked verify:human task's own ask needs no Architect draft.
    const parkedId = /^(?:verify-human|machine-judge):([A-Za-z0-9][A-Za-z0-9-]*)$/.exec(proposal.id)?.[1];
    const reframed = (proposal.reframeHistory ?? []).some((round) => !round.retracted);
    // A task already released to the fleet is never offered for release again. A caller that cannot say whether the
    // task was released (no isReleasedHumanTask) gets no draft-free release: unknown is not "no". Every caller in
    // this repo supplies one; the terminal verbs build it with releasedHumanTaskPredicate.
    if (parkedId && !reframed && isReleasableTask(ctx.plan.byId.get(parkedId)) && ctx.isReleasedHumanTask?.(parkedId) === false &&
      proposal.evidenceAnchors.every((a) => ctx.grepAnchorTrue(a)) &&
      !(proposal.conflictsWith ?? []).some((id) => ctx.openProposalIds.has(id))) {
      reasons.push(...parkedDependencyReasons(ctx.plan.byId.get(parkedId), ctx));
      return reasons.length > 0
        ? { proposalId: proposal.id, state: "not_ready", reasons, ...referentUnverified }
        : { proposalId: proposal.id, state: "ready", reasons, releaseTaskId: parkedId, proposal, ...referentUnverified };
    }
    reasons.push({ predicate: "drafted", detail: "not-drafted: no drafted candidate available yet" });
    return { proposalId: proposal.id, state: "not_ready", reasons, ...referentUnverified };
  }

  const draftStale = isDraftStale(draft, proposal.evidenceAnchors);

  if (draft.releaseTaskId !== undefined) {
    const task = ctx.plan.byId.get(draft.releaseTaskId);
    const valid = parkedProposalTaskId(proposal.id) === draft.releaseTaskId && isReleasableTask(task);
    if (!valid) reasons.push({ predicate: "lint_clean", detail: "draft-unclean: RELEASE must name this proposal's parked task" });
    if (draftStale || proposal.evidenceAnchors.some((a) => !ctx.grepAnchorTrue(a))) {
      reasons.push({ predicate: "evidence_anchors", detail: "evidence-drifted: release draft anchors are stale" });
    }
    if ((proposal.conflictsWith ?? []).some((id) => ctx.openProposalIds.has(id))) {
      reasons.push({ predicate: "no_conflict", detail: "conflict: release proposal conflicts with another open proposal" });
    }
    reasons.push(...parkedDependencyReasons(task, ctx));
    return reasons.length > 0
      ? { proposalId: proposal.id, state: "not_ready", reasons, draftStale, ...referentUnverified }
      : { proposalId: proposal.id, state: "ready", reasons, releaseTaskId: draft.releaseTaskId, proposal, ...referentUnverified };
  }

  const verdict = fragmentVerdict(ctx.fragmentMemo, ctx.plan, draft.fragmentYaml, proposal.id);
  const fragment = verdict.parsed;
  if ("error" in fragment) {
    reasons.push({ predicate: "lint_clean", detail: `draft-unclean: fragment failed to parse — ${fragment.error}` });
  } else if (fragment.plan.tasks.length === 0) {
    reasons.push({ predicate: "lint_clean", detail: `draft-unclean: ${EMPTY_DRAFT}` });
  } else {
    const stampLine = composeStampLine(proposal.id, draft.stampLine, fragment.plan.tasks.map((t) => t.id), ctx.clock);
    draft = { ...draft, fragmentYaml: verdict.judged, stampLine };
    reasons.push(...dependencyReasons(unmetOutsideDeps(ctx.plan, fragment.plan, ctx.isMerged, ctx.depsUnobservable)));
    const repoFacts = ctx.draftRepoFacts ?? HARNESS_FACTS;
    verdict.blocking ??= blockingLintMessages(ctx.plan, fragment.plan, lintPlan, repoFacts)
      .filter((message) => !message.includes("[draft-path-missing]"));
    const blocking = [
      ...verdict.blocking,
      ...fragment.plan.tasks.flatMap((task) => draftMissingPathViolations(task, repoFacts)
        .map((v) => `${task.id}: [${v.check}] ${v.message}`)),
      ...stampLineViolations(proposal.id, draft.stampLine, fragment.plan.tasks.map((t) => t.id)).map((v) => `stamp: ${v.message}`),
    ];
    if (blocking.length > 0) {
      reasons.push({ predicate: "lint_clean", detail: `draft-unclean: lint-plan violation(s) — ${blocking.join("; ")}` });
    }
  }

  const driftedAnchors = proposal.evidenceAnchors.filter((a) => !ctx.grepAnchorTrue(a));
  if (driftedAnchors.length > 0 || draftStale) {
    const anchorNote = driftedAnchors.length > 0 ? driftedAnchors.map((a) => a.description).join(", ") : "cached draft's anchor set is stale";
    reasons.push({ predicate: "evidence_anchors", detail: `evidence-drifted: ${anchorNote}` });
  }

  const openConflicts = (proposal.conflictsWith ?? []).filter((id) => ctx.openProposalIds.has(id));
  if (openConflicts.length > 0) {
    reasons.push({ predicate: "no_conflict", detail: `conflict: open proposal(s) ${openConflicts.join(", ")} conflict with this one` });
  }

  if (reasons.length === 0) {
    return { proposalId: proposal.id, state: "ready", reasons: [], draftStale, draft, proposal, ...referentUnverified };
  }
  return { proposalId: proposal.id, state: "not_ready", reasons, draftStale, ...referentUnverified };
}

// ── The draft rung: pure prompt + parser (LLM call is harness-owned, run-task.ts) ─────────

/** The bounded Architect worker's prompt for ONE proposal — a fragment plus the stamp line, nothing else. The worker
 *  has Read/Grep/Glob only, enforced by {@link INBOX_DRAFT_DISALLOWED_TOOLS}. */
const SCOPE_HINT = "files: — the repo-relative paths this task will touch";
const AFTER_CHECK_FORM = "after_check: {step: <ledger step>, match: {<field>: <value>}, has: [<field>], appears_when: {step: <ledger step>}}";
const LEDGER_EVIDENCE_FORM = "ledger_evidence: {steps: [<exact ledger step names it counts>], window_days: <whole days>}";

/**
 * W1-T2591 — the tools the draft prompt already claims this rung does not have, now enforced.
 *
 * THE TRAP. That prompt sentence was the only thing between a draft worker and the checkout, and after #3588
 * parallelised `runDraftRung` it stopped being enough: one worktree per batch is now shared by up to {@link
 * DAEMON_DRAFT_BATCH_CAP} lanes, and worker HOMES are isolated while the cwd is not. The rung needs none of these
 * tools, so enforcement is cheaper than per-lane worktrees, which would multiply checkout disk by the cap on a host
 * that hit 100% full (W1-T2585). Why: the measured settings/worker.json permissions — docs/forensics/inbox.md.
 */
export const INBOX_DRAFT_DISALLOWED_TOOLS: readonly string[] = ["Write", "Edit", "NotebookEdit", "Bash"];

/** Raised instead of silently pasting the whole plan back into the prompt when it cannot be
 *  projected. Falling back to the full file would restore the 258K-token request this exists to
 *  remove, and it would do it invisibly. */
export class PlanProjectionError extends RmdError {
  constructor(reason: string) {
    super("usage", 1, `cannot project plan/tasks.yaml for depends_on grounding: ${reason}`, { reason });
  }
}

/** The fields a `depends_on` choice actually reads. Everything else in a task record -- rationale,
 *  design, acceptance, files, note, plan_refs -- is 94% of the bytes and answers a different
 *  question. The worker keeps Read/Grep/Glob, so a task it wants in full is one tool call away. */
export const PLAN_PROJECTION_FIELDS = ["title", "status", "type", "depends_on"] as const;

export type DraftPlan = string | Pick<Plan, "tasks">;

let draftPlanTextMemo: { text: string; rows: unknown } | undefined;
let draftPlanTextParses = 0;

export function draftPlanTextParseCount(): number { return draftPlanTextParses; }

function draftPlanRows(plan: DraftPlan): unknown {
  if (typeof plan !== "string") return plan.tasks;
  if (draftPlanTextMemo?.text === plan) return draftPlanTextMemo.rows;
  draftPlanTextParses++;
  const rows: unknown = parseYaml(plan);
  draftPlanTextMemo = { text: plan, rows };
  return rows;
}

export async function readDraftPlan(worktreePath: string, cache?: PlanBlobCache): Promise<Plan> {
  const plan = await loadPlanAtRefAsync(worktreePath, "plan/tasks.yaml", "HEAD", undefined, undefined, cache);
  const tasks = plan.tasks.map(task => ({ ...task, sourcePath: join(worktreePath, task.sourcePath!.slice("HEAD:".length)) }));
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
}

/**
 * Project plan/tasks.yaml down to what grounds a `depends_on` field.
 *
 * MEASURED 2026-09-15 over 269 tasks on origin/main: the full file is 1,031,510 bytes (~257,877
 * tokens) and was 97.9% of every inbox_draft request. This projection is 61,303 bytes (~15,325
 * tokens, 5.9%), which fits gpt-oss-120b's 131,072 window with ~8x headroom -- the lane could not
 * reach that deployment AT ALL before, and was pinned to gpt-5-nano by prompt size rather than by
 * preference.
 *
 * TITLES ARE EMITTED WHOLE -- never a clipped title. In this repo a title IS the finding, a long
 * sentence carrying the defect rather than a label, so clipping one to save a further 1% would
 * degrade exactly the signal a dependency choice reads.
 *
 * EVERY OPEN TASK APPEARS. A projection that dropped an open row would make a real dependency
 * unnameable, which is a worse failure than a large prompt: the worker would invent an id or omit
 * the edge. W1-T14296: a merged or done task is left out unless its id is in `keepIds` (the ids the
 * proposal names), because a depends_on on it is already satisfied. MEASURED 2026-11-22: every
 * draft prompt carried ~2,047,965 index chars over 6,224 tasks, 4,516 of them landed.
 */
export function planProjectionForDependsOn(planText: string, keepIds: ReadonlySet<string> = new Set()): string {
  return dependsOnIndexFromRows(projectPlanRows(planText), keepIds).text;
}

/** One projected task row; `landed` is plan.ts's reading of its status, `candidate` what the shortlist scores. */
interface ProjectedPlanRow {
  id: string;
  landed: boolean;
  text: string;
  candidate: DependsOnCandidateRow;
}

/** The depends_on index a draft prompt carries; `omitsLanded` says whether any landed row was left out, and
 *  `shortlist` whether open rows were left out too (config `inboxDraftIndex: "topk"`). */
export interface PlanDependsOnIndex {
  text: string;
  omitsLanded: boolean;
  shortlist?: true;
  /** A redraft's index: only the rows its last draft cited and the proposal names ({@link citedDependsOnIndex}). */
  cited?: true;
}

/** config.json `inboxDraftIndex`: "full" lists every open task; "topk", the host default, lists the shortlist. */
export type InboxDraftIndexMode = "full" | "topk";

export function hostInboxDraftIndexMode(config: { inboxDraftIndex?: InboxDraftIndexMode }): InboxDraftIndexMode {
  return config.inboxDraftIndex ?? "topk";
}

/** plan.ts's own landed reading (its MERGED_STATUSES behind `unmetDependencies`' default resolver), so this file
 *  keeps no second list: a status is landed exactly when a dependency on a task holding only it is satisfied. */
function statusHasLanded(status: unknown): boolean {
  if (typeof status !== "string") return false;
  const probe = { id: "landed-probe", status, depends_on: [] } as unknown as Task;
  return unmetDependencies({ tasks: [probe], byId: new Map([[probe.id, probe]]) }, { ...probe, depends_on: [probe.id] }).length === 0;
}

function dependsOnIndexFromRows(rows: readonly ProjectedPlanRow[], keepIds: ReadonlySet<string>): PlanDependsOnIndex {
  const kept = rows.filter((row) => !row.landed || keepIds.has(row.id));
  return { text: kept.map((row) => row.text).join("\n"), omitsLanded: kept.length < rows.length };
}

/** The proposal's own text: its id, summary and live reframe rounds, which {@link proposalNamedTaskIds} and the shortlist read. */
function proposalText(proposal: Proposal): string {
  return [proposal.id, proposal.summary, ...(proposal.reframeHistory ?? []).filter((round) => !round.retracted).map((round) => round.feedback)].join("\n");
}

/** Every whole id-shaped token in the proposal's own text (its id, summary and live reframe rounds): a landed task
 *  it names keeps its index row. Whole tokens, so `W1-T5` never matches inside `W1-T55`. A split, not a matching
 *  regex: a backtracking id pattern is quadratic on a long dashless summary and spun a 300K-char proposal. */
function proposalNamedTaskIds(proposal: Proposal): Set<string> {
  const text = proposalText(proposal);
  return new Set(text.split(/[^A-Za-z0-9-]+/).map((token) => token.replace(/^-+|-+$/g, "")));
}

function dependsOnIndexFor(proposal: Proposal, rows: readonly ProjectedPlanRow[]): PlanDependsOnIndex {
  return dependsOnIndexFromRows(rows, proposalNamedTaskIds(proposal));
}

/** The rows the shortlist may draw on (every open row, and a landed one the proposal names) and the ids it keeps:
 *  the named rows, the top `k` scored, and every open row one of those depends on (one hop). */
function shortlistFor(proposal: Proposal, rows: readonly ProjectedPlanRow[], k?: number): { open: ProjectedPlanRow[]; kept: Set<string> } {
  const named = proposalNamedTaskIds(proposal);
  const text = proposalText(proposal);
  const paths = pathsInText(text);
  const open = rows.filter((row) => !row.landed || named.has(row.id));
  const kept = new Set(dependsOnShortlistWithDependencies(open.map((row) => row.candidate),
    { text, files: paths, planRefs: [...named, ...paths], namedIds: new Set(open.filter((row) => named.has(row.id)).map((row) => row.id)) }, k));
  return { open, kept };
}

/** The "topk" index: the rows {@link shortlistFor} keeps, a named landed row too (as the full index keeps it). Rows
 *  keep the full index's text and plan order. */
function dependsOnShortlistIndexFor(proposal: Proposal, rows: readonly ProjectedPlanRow[], k?: number): PlanDependsOnIndex {
  const { open, kept } = shortlistFor(proposal, rows, k);
  const shortlisted = open.filter((row) => kept.has(row.id));
  return { text: shortlisted.map((row) => row.text).join("\n"), omitsLanded: open.length < rows.length, shortlist: true };
}

/** The fragment's depends_on ids that are real OPEN plan rows, in citation order: a NEW-n placeholder, a landed id
 *  and an id the plan lacks all drop. Throws on a fragment that does not parse; the caller logs nothing then. */
function fragmentOpenDependsOn(fragmentYaml: string, rows: readonly ProjectedPlanRow[]): string[] {
  const open = new Set(rows.filter((row) => !row.landed).map((row) => row.id));
  const records = parseYaml(fragmentYaml) as unknown;
  const cited: string[] = [];
  for (const record of Array.isArray(records) ? records : []) {
    const deps = record !== null && typeof record === "object" ? (record as { depends_on?: unknown }).depends_on : undefined;
    for (const dep of stringList(deps)) if (open.has(dep)) cited.push(dep);
  }
  return cited;
}

/** inbox.draft_shortlist_recall's evidence for one lint-clean fragment, in either index mode: what the shortlist at
 *  `k` would hold for this proposal against what the fragment cited. Undefined when it cannot be computed (an
 *  unparseable fragment, say): the row is evidence only, and the draft it describes is cached either way. */
function draftShortlistRecallFromRows(proposal: Proposal, rows: readonly ProjectedPlanRow[], fragmentYaml: string, k: number): ShortlistRecall | undefined {
  try {
    return shortlistRecall(fragmentOpenDependsOn(fragmentYaml, rows), shortlistFor(proposal, rows, k).kept);
  } catch {
    // Deliberate: the recall row is optional evidence beside a draft the rung caches regardless; an absent row and a
    // failed computation both mean "no evidence for this draft", so nothing is logged and the rung carries on.
    return undefined;
  }
}

/** The index a draft prompt carries under `mode`; "full" (and an absent mode) is {@link dependsOnIndexFor} unchanged. */
export function draftPlanIndex(proposal: Proposal, currentPlanText: string, mode: InboxDraftIndexMode = "full", k?: number): PlanDependsOnIndex {
  return draftPlanIndexFromRows(proposal, projectPlanRows(currentPlanText), mode, k);
}

function draftPlanIndexFromRows(proposal: Proposal, rows: readonly ProjectedPlanRow[], mode: InboxDraftIndexMode | undefined, k?: number): PlanDependsOnIndex {
  return mode === "topk" ? dependsOnShortlistIndexFor(proposal, rows, k) : dependsOnIndexFor(proposal, rows);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** `state/DRAFT_RETRY_FULL_INDEX`: while present, a redraft carries the full index again, as before the cited one. */
export const DRAFT_RETRY_FULL_INDEX_FILE = "DRAFT_RETRY_FULL_INDEX";

const CITED_INDEX_LINE = "This index lists only the tasks your last draft cited and the proposal names; Grep plan/tasks.yaml and plan/tasks.d/ for any other dependency.";
const CITED_LANDED_LINE = "A dependency on a merged or done task is already satisfied, so leave it out of depends_on.";

/** The ids a failed fragment's depends_on names, as a list or a comma string. */
function fragmentDependsOnIds(fragmentYaml: string): string[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(fragmentYaml);
  } catch {
    // An unparseable fragment cites nothing: the index keeps the proposal's own ids, and draft-parse reports the YAML.
    return [];
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((task) => {
    const dependsOn = typeof task === "object" && task !== null ? (task as Record<string, unknown>)["depends_on"] : undefined;
    return (Array.isArray(dependsOn) ? dependsOn : [dependsOn])
      .flatMap((id) => typeof id === "string" || typeof id === "number" ? String(id).split(/[\s,[\]]+/) : []).filter(Boolean);
  });
}

/** W1-T4442 meant a redraft to carry no copy of the first prompt, yet each one repeated it, full index included.
 *  This index keeps only the rows a redraft can still need, in plan order and row text. */
function citedDependsOnIndex(proposal: Proposal, rows: readonly ProjectedPlanRow[], fragments: readonly string[]): PlanDependsOnIndex {
  const keep = new Set([...proposalNamedTaskIds(proposal), ...fragments.flatMap(fragmentDependsOnIds)]);
  return { text: rows.filter((row) => keep.has(row.id)).map((row) => row.text).join("\n"), omitsLanded: false, cited: true };
}

/** The failed fragment a relint prompt ends with ({@link inboxDraftRelintPrompt}). */
function relintPromptFragment(relintPrompt: string): string | undefined {
  const at = relintPrompt.indexOf(RELINT_FRAGMENT_LABEL);
  return at < 0 ? undefined : relintPrompt.slice(at + RELINT_FRAGMENT_LABEL.length);
}

const RELINT_FRAGMENT_LABEL = "\nThe fragment you must fix:\n";

function projectPlanRows(plan: DraftPlan): ProjectedPlanRow[] {
  let parsed: unknown;
  try {
    parsed = draftPlanRows(plan);
  } catch (error) {
    throw new PlanProjectionError(`the plan is not parseable YAML (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!Array.isArray(parsed)) throw new PlanProjectionError("the plan did not parse to a list of tasks");
  const rows: ProjectedPlanRow[] = [];
  for (const task of parsed) {
    if (typeof task !== "object" || task === null) throw new PlanProjectionError("a plan entry is not a mapping");
    const record = task as Record<string, unknown>;
    const id = record["id"];
    if (typeof id !== "string" || id.length === 0) throw new PlanProjectionError("a plan entry has no string id");
    const lines = [`- id: ${id}`];
    for (const field of PLAN_PROJECTION_FIELDS) {
      const value = record[field];
      if (value === undefined || value === null || value === "") continue;
      lines.push(`  ${field}: ${Array.isArray(value) ? value.join(", ") : String(value)}`);
    }
    rows.push({ id, landed: statusHasLanded(record["status"]), text: lines.join("\n"), candidate: { id,
      title: typeof record["title"] === "string" ? record["title"] : "", body: typeof record["rationale"] === "string" ? record["rationale"] : undefined,
      files: stringList(record["files"]), planRefs: stringList(record["plan_refs"]), dependsOn: stringList(record["depends_on"]) } });
  }
  if (rows.length === 0) throw new PlanProjectionError("the plan projected to zero tasks");
  return rows;
}

/**
 * W1-T4442 — the ONE worked example the draft prompt shows the shape it parses against, so the
 * drafting model no longer has to GUESS what "acceptance" or "type" mean from a bare field list.
 */
export function inboxDraftExampleFragmentYaml(): string {
  const exampleType: (typeof TASK_TYPES)[number] = TASK_TYPES.includes("implement") ? "implement" : TASK_TYPES[0];
  return [
    "- id: NEW-1",
    '  title: "Tighten the empty-input guard in parseTasksFromYaml"',
    "  repo: remudero",
    "  depends_on: []",
    `  type: ${exampleType}`,
    "  verify: auto",
    "  risk: medium",
    "  status: queued",
    "  attempts: 0",
    "  files:",
    "    - src/lib/plan.ts",
    "  design: |",
    "    INVARIANT a-valid-input-parses-as-before: every non-empty input parses as before.",
    "  acceptance:",
    '    - claim: "parseTasksFromYaml rejects an empty input instead of throwing a TypeError"',
    '      proof: "unit test: NEW-1 criterion 1: an empty input is rejected, not a TypeError"',
    '    - claim: "invariant:a-valid-input-parses-as-before — every non-empty input parses as before"',
    '      proof: "unit test: NEW-1 criterion 2: a non-empty input parses as before"',
    "      kind: guard",
    '  origin: "architect"',
  ].join("\n");
}

/** W1-T18636: what the drafter is told about its refused draft. "It passes on main" has two causes, so it must say which. */
function filingRefusalLines(refusal: FilingRefusal | undefined): string[] {
  if (!refusal) return [];
  return [
    "=== YOUR LAST DRAFT WAS REFUSED WHEN IT WAS FILED ===",
    `The refusal: ${refusal.reason}`,
    "The refused draft:",
    refusal.fragmentYaml.trim(),
    "",
    "Do not send that draft again; the harness refuses an unchanged one. Read the files the refusal names first.",
    "If it says a proof already passes on main, find out which is true: the proof was too weak (the work is still open), or the work",
    "is done. Weak proof: draft the open work with a proof that fails on main. If it names a task that is already filed, draft only",
    "what that task does not cover, and say in the rationale what differs.",
    "If nothing is left to file, print an empty list, [], as the fragment, and in STAMP: say what shows it (the file and symbol, or",
    "the task id). Here an empty list is allowed, also in the JSON form, whatever the schema says about its length. It files nothing",
    "and closes nothing. Never invent work to avoid it.",
    "",
  ];
}

export function inboxDraftPrompt(proposal: Proposal, currentPlanText: DraftPlan, runId: string,
  planIndex: PlanDependsOnIndex = dependsOnIndexFor(proposal, projectPlanRows(currentPlanText))): string {
  const parked = parkedProposalTask(proposal.id, currentPlanText);
  // W1-T194: retraction is STRUCTURAL — a retracted round is omitted entirely, never summarised. Numbering stays
  // POSITIONAL against the FULL history, so "round N" always means the same round.
  const history = proposal.reframeHistory ?? [];
  const numbered = history.map((round, i) => ({ round, n: i + 1 }));
  const survivors = numbered.filter(({ round }) => !round.retracted);
  const retractedRounds = numbered.filter(({ round }) => round.retracted).map(({ n }) => n);
  const feedbackBlock: string[] =
    survivors.length === 0 && retractedRounds.length === 0
      ? []
      : [
          "=== OPERATOR FEEDBACK (rmd reframe, P25 iii — address EVERY round below in this redraft) ===",
          ...survivors.map(({ round, n }) => `${n}. ${round.feedback}`),
          ...(retractedRounds.length > 0
            ? [
                `(round${retractedRounds.length > 1 ? "s" : ""} ${retractedRounds.join(", ")} retracted by the ` +
                  "operator — omitted above; preserved in reframeHistory, never redrafted against)",
              ]
            : []),
          "",
        ];

  return [
    "You are the REMUDERO ARCHITECT drafting a RATIFICATION CANDIDATE for one open plan proposal",
    "(MASTER-PLAN §7/P25). You ride a HIGHER tier than implement workers (G-17). You have NO",
    "Write/Edit/Bash tools — you cannot touch a file or run git. Your job ends when you have",
    "printed the fragment + summary below; the harness caches it and never commits it on your say-so.",
    "",
    "=== THE PROPOSAL ===",
    `id: ${proposal.id}`,
    proposal.summary,
    "",
    ...feedbackBlock,
    ...filingRefusalLines(proposal.filingRefusal),
    ...(parked ? ["=== EXISTING PARKED SHARD ===", stringifyYaml({ title: parked.title, files: parked.files, acceptance: parked.acceptance }),
      "First check whether releasing this shard as it stands satisfies the proposal and every reframe round.",
      `Whenever the reframe rounds do not ask for different work, print RELEASE: ${parked.id} instead of a FRAGMENT.`,
      "A RELEASE files no new task. Do not rewrite this shard as invented new tasks.", ""] : []),
    "Approving this proposal IS the operator's human judgment, so every task you file is `verify: auto` with proofs an",
    "agent can run. A `verify: human` task re-asks the question and never dispatches. The one exception is a task whose",
    "`files:` names a `.github/workflows/` path, which the fleet cannot build.",
    "",
    "=== GROUND ===",
    "Grep/Read MASTER-PLAN.md, LEARNINGS.md, and DECISIONS.md for what is already decided; an",
    "INDEX of the current plan/tasks.yaml is pasted below so you cite REAL existing task ids in",
    "depends_on. It is an index, NOT the whole plan: each task shows only id, title, status, type",
    "and depends_on. If you need a task's rationale, design or acceptance, Read plan/tasks.yaml —",
    "you have Read/Grep/Glob and the file is in this worktree. Do not assume a field you cannot see.",
    ...(planIndex.cited ? [CITED_INDEX_LINE, CITED_LANDED_LINE] : planIndex.omitsLanded ? ["This index lists OPEN tasks only, plus any landed task the proposal names:",
      "a dependency on a merged or done task is already satisfied, so leave it out of depends_on."] : []),
    "",
    "=== plan/tasks.yaml INDEX (id, title, status, type, depends_on — for depends_on grounding) ===",
    ...(planIndex.shortlist ? ["This is a shortlist; Grep plan/tasks.yaml and plan/tasks.d/ for any other dependency."] : []),
    planIndex.text,
    "",
    "=== TASK IDS — PLACEHOLDERS ONLY, never a real W1-Tnnn id (feedback#fb-1784766965325-c7b673) ===",
    "Every task you draft gets its `id:` from a PLACEHOLDER, not a guess: NEW-1, NEW-2, NEW-3, ...",
    "numbered in the order the tasks appear in your fragment. `rmd approve` mints and reserves the",
    "real ids for you when the operator approves — picking one yourself risks colliding with",
    "another proposal drafted in the same window. If a drafted task's depends_on points at ANOTHER",
    "task inside THIS SAME fragment, cite that task's placeholder (e.g. `depends_on: [NEW-1]`) —",
    "never a guessed real id. A depends_on on an EXISTING task already in plan/tasks.yaml above",
    "stays that task's real W1-T id, unchanged. The harness derives the stamp's task list from your fragment;",
    "`rmd approve` rewrites every placeholder to its real id together.",
    "",
    "=== OUTPUT (exactly this shape, nothing else) ===",
    "Print ONE or more new tasks.yaml entries (schema v1 — id/title/repo/depends_on/type/verify/",
    "risk/status/attempts/acceptance/origin/files at minimum) between the two FRAGMENT markers below,",
    // W1-T509-adjacent, W1-T512: an absent or empty `files:` is fail-closed at dispatch — `overlappingPaths` reports
    // it as overlapping every candidate, so it can never batch.
    "then STAMP: followed only by the one-line summary of the work, without dates, times or ids.",
    "The harness supplies the proposal id, UTC date and fragment task ids for MASTER-PLAN.md's stamp.",
    "\"RATIFICATION CANDIDATE\" and \"§7/P25\" above name this PROCESS: never put them in a task title.",
    `Every task MUST declare ${SCOPE_HINT} — never omit it and never leave it empty.`,
    // W1-T11746's design-invariant-proof check (invariantSlugViolations) was stated only by the example below.
    "Every `type: implement` task's design: MUST hold one line `INVARIANT <slug>: <statement>` (slug: a-z, 0-9, -) per prior",
    "behavior it keeps, each mapped by ONE claim `invariant:<slug>` with its own proof, or else the line `NO-INVARIANTS: <reason>`.",
    `A \`type: recon\` or \`type: diagnose\` task that reads host ledger rows MUST carry \`${LEDGER_EVIDENCE_FORM}\`: its worker cannot`,
    "read the ledger, and gets only the rows named there. `run_ids: [<run or task id>]` selects the rows that name an id instead.",
    `A \`type: implement\` task whose result shows in ledger rows says so with \`${AFTER_CHECK_FORM}\`: \`step\` alone names rows that`,
    "should become rarer; with `appears_when`, `step` names rows the new behaviour writes and `appears_when` the rows that show it had a chance to run.",
    "Every files: path must exist in this checkout or origin/main: confirm with Glob before listing it.",
    ...EXISTING_TEST_SCOPE_RULES,
    "A new file is either test/<folder>/<task-title-slug>.test.ts, where <folder> is the folder placeTest computes from the src modules in files: (see `rmd test-place`; never directly under test/), or declared in design on its own CREATES: <path> line.",
    "A CREATES path is new-file scope only, never the call site of a call-site proof. Every proof must fail on main, except a `kind: guard` criterion's.",
    ...GUARD_CRITERION_RULES,
    "Title every `unit test:` proof `NEW-<n> criterion <k>: <what it proves>` (n: the task's placeholder, k: the criterion's position), invariant and kind: guard criteria included: a title an existing test already carries passes on main, and the draft is refused.",
    'Every acceptance `proof:` value MUST be double-quoted (for example, `proof: "grep: symbol in src/file.ts"`): a proof contains a colon and unquoted YAML is invalid.',
    "RAW YAML ONLY between the FRAGMENT markers — do NOT wrap it in a markdown code fence",
    "(no ```yaml or ``` line before or after it); the harness parses the fragment as YAML",
    "verbatim, and a fence around it fails that parse.",
    "",
    // W1-T4864: the structured route — the harness renders the YAML, so it cannot fail to parse.
    "PREFERRED — emit the SAME tasks as DATA: a JSON array between `=== FRAGMENT JSON START ===` and",
    "`=== FRAGMENT JSON END ===` (instead of the YAML FRAGMENT markers), then the STAMP line. The harness",
    "validates it against this JSON schema and renders the YAML itself, so quoting and indentation cannot fail:",
    JSON.stringify(INBOX_DRAFT_FRAGMENT_SCHEMA),
    "",
    `Valid \`type:\` values (a closed enum — anything else is rejected): ${TASK_TYPES.join(", ")}.`,
    "`acceptance:` is a LIST of mappings, never a string and never a bare list of strings. Each",
    "item has a `claim:` (what becomes true) AND a `proof:` (how a reviewer checks it), both",
    "double-quoted, like this ONE COMPLETE WORKED EXAMPLE for an unrelated, illustrative proposal —",
    "never copy its id, title or content, only its SHAPE, into your own answer below:",
    "",
    "=== EXAMPLE FRAGMENT START (illustrative only) ===",
    inboxDraftExampleFragmentYaml(),
    "=== EXAMPLE FRAGMENT END ===",
    "STAMP: illustrative example only",
    "",
    "Now draft YOUR OWN task(s) for THIS proposal, in that same shape, between the two REAL",
    "markers below:",
    "",
    "=== FRAGMENT START ===",
    "<the new tasks.yaml entries as YAML — a list of task mappings>",
    "=== FRAGMENT END ===",
    "STAMP: <the one-line summary>",
    "",
    `(run: ${runId})`,
  ].join("\n");
}

export interface ParsedDraft {
  releaseTaskId?: string;
  fragmentYaml: string;
  stampLine: string;
}

/** The draft the rung lints and caches (blocked tasks queued, STAMP composed); the in-spawn eval judges it too. */
export function composeDraftStamp(proposalId: string, draft: ParsedDraft, clock?: Clock): ParsedDraft {
  if (draft.releaseTaskId !== undefined) return draft;
  const fragmentYaml = queueDraftedBlockedTasks(draft.fragmentYaml);
  const fragment = safeParseFragment(fragmentYaml, proposalId);
  const ids = "error" in fragment ? [] : fragment.plan.tasks.map((task) => task.id);
  return { ...draft, fragmentYaml, stampLine: composeStampLine(proposalId, draft.stampLine, ids, clock) };
}

const FRAGMENT_RE = /=== FRAGMENT START ===\r?\n([\s\S]*?)\r?\n=== FRAGMENT END ===/g;
const STAMP_RE = /^[ \t]*STAMP:[ \t]*(.+)$/gim;
const FENCE_LINE_RE = /^```[A-Za-z0-9_+-]*[ \t]*$/;

/**
 * Strip a markdown code fence wrapping an Architect-drafted fragment, so a FENCED draft parses as plain YAML instead
 * of falsely failing the `lint_clean` predicate (W1-T173). A NO-OP when the fragment is not fenced. FAILS LOUD
 * ({@link PlanError}) on a malformed fence rather than guessing where the content ends, because a silent partial
 * strip could truncate real tasks unseen. Why: the P19 inaugural ratification this rejected —
 * docs/forensics/inbox.md.
 */
export function stripMarkdownFence(fragmentYaml: string): string {
  const lines = fragmentYaml.split(/\r?\n/);
  // An Architect's fragment may have incidental leading/trailing blank lines around the fence itself — only the
  // first/last NON-blank line counts as a candidate fence marker.
  let start = 0;
  while (start < lines.length && lines[start].trim() === "") start++;
  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === "") end--;
  if (start > end) return fragmentYaml; // all-blank: nothing to strip, nothing to parse either

  if (!FENCE_LINE_RE.test(lines[start].trim())) return fragmentYaml; // no opening fence at all

  const closeIsFence = start !== end && lines[end].trim() === "```";
  if (!closeIsFence) {
    throw new PlanError("draft fragment has an opening ``` fence with no matching closing ``` — refusing to guess where it ends");
  }
  // A stray standalone ``` line strictly BETWEEN open and close is a malformed/nested fence — fail loud rather than
  // silently picking the first/last markers and truncating content.
  for (let i = start + 1; i < end; i++) {
    if (FENCE_LINE_RE.test(lines[i].trim())) {
      throw new PlanError(`draft fragment has a stray \`\`\` fence marker mid-document at line ${i + 1} — refusing to guess where it ends`);
    }
  }
  return lines.slice(start + 1, end).join("\n");
}


/** What a failed draft parse can be told apart into. COUNTS AND A LENGTH ONLY — never worker
 *  content: a draft that failed may still have printed credentials, and a diagnostic that leaks
 *  them is a worse defect than the one it explains. */
export interface DraftParseFailure {
  fragments: number;
  stamps: number;
  outputChars: number;
  /** Absent when BOTH markers were present — that is not a parse failure at all. */
  reason?: string;
}

/**
 * W1-T3350 — WHY a draft failed to parse, as four distinguishable causes rather than one string.
 *
 * `parseDraftedCandidate` returns `null` when either marker is missing, and the failure site logged
 * one fixed message for every case. MEASURED over the ledger union: 951 `inbox.draft_error` rows,
 * 947 of them that identical message, carrying nothing but `proposal_id` — no size, no
 * which-marker, no empty-vs-prose. Four causes with four different fixes, recorded as one.
 *
 * That is the #981 defect class — a row whose stated reason cannot identify the decision that
 * produced it — and it is live: the same union shows the failure recurring at 46.1% / 74.7% / 69.7%
 * on 2026-09-08/09/10, after running at 1-6% for the week before. Nobody noticed, because 947
 * identical strings cannot show a shape.
 */
export function describeDraftParseFailure(text: string): DraftParseFailure {
  const fragments = [...text.matchAll(FRAGMENT_RE)].length;
  const stamps = [...text.matchAll(STAMP_RE)].length;
  const outputChars = text.length;
  const reason =
    fragments > 0 && stamps > 0
      ? undefined
      : outputChars === 0
        ? "the worker produced no output at all — nothing to parse (a refusal, a crash, or a spawn that never ran)"
        : fragments === 0 && stamps === 0
          ? "the worker produced output carrying NEITHER marker — it answered in prose instead of the fragment contract"
          : stamps === 0
            ? "the worker emitted a FRAGMENT but no STAMP line — the draft exists and its self-report does not"
            : "the worker emitted a STAMP but no FRAGMENT — it reported on a draft it never printed";
  return { fragments, stamps, outputChars, ...(reason === undefined ? {} : { reason }) };
}

export function draftContractMissShape(text: string, worker?: Pick<WorkerResult, "isError" | "subtype" | "openWeightEmptyReply">): string {
  if (/^RELEASE:/m.test(text)) return "release";
  if (text.trim() === "") {
    if (worker?.isError !== true) return worker?.openWeightEmptyReply ? `empty-${worker.openWeightEmptyReply.cause}` : "empty";
    const subtype = String(worker.subtype ?? "unknown").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^error-?/, "").slice(0, 40);
    return `error-${subtype || "unknown"}`;
  }
  const stamp = new RegExp(STAMP_RE.source, STAMP_RE.flags).test(text);
  const fragment = new RegExp(FRAGMENT_RE.source).test(text) || new RegExp(FRAGMENT_JSON_RE.source).test(text);
  if (!stamp && !fragment) return "prose";
  if (!stamp) return "no-stamp";
  if (!fragment) return "no-fragment";
  return "other";
}

function parkedProposalTaskId(proposalId: string): string | undefined {
  return /^(?:machine-judge|verify-human|verify-human-automate):([A-Za-z0-9][A-Za-z0-9-]*)$/.exec(proposalId)?.[1];
}

function isReleasableTask(task: { verify?: unknown; status?: unknown; dispatch_hold?: unknown } | undefined): boolean {
  return task?.verify === "human" && task.status === "queued" && task.dispatch_hold !== true;
}

function parkedProposalTask(proposalId: string, plan: DraftPlan): Record<string, unknown> | undefined {
  const id = parkedProposalTaskId(proposalId);
  if (!id) return undefined;
  const rows = draftPlanRows(plan);
  if (!Array.isArray(rows)) return undefined;
  const task = rows.find((row) => row?.id === id);
  return isReleasableTask(task) ? task : undefined;
}

/** Parse a validated RELEASE or the last FRAGMENT/STAMP pair; malformed fences throw into the rung's isolation. */
export function parseDraftedCandidate(text: string, proposal?: Proposal, currentPlanText?: DraftPlan): ParsedDraft | null {
  const releases = [...text.matchAll(/^RELEASE:[ \t]*([^\s]+)[ \t]*\r?$/gm)];
  if (releases.length > 0) {
    const task = proposal && currentPlanText ? parkedProposalTask(proposal.id, currentPlanText) : undefined;
    if (releases.length !== 1 || task?.id !== releases[0][1] || /=== FRAGMENT(?: JSON)? START ===/.test(text)) return null;
    return { releaseTaskId: releases[0][1], fragmentYaml: "", stampLine: "" };
  }
  const stamps = [...text.matchAll(STAMP_RE)];
  // W1-T4864: a STRUCTURED fragment wins over a YAML one — its YAML is the harness's, so it cannot fail to parse.
  const structured = [...text.matchAll(new RegExp(FRAGMENT_JSON_RE, "g"))];
  if (structured.length > 0 && stamps.length > 0) {
    return {
      fragmentYaml: fragmentJsonToYaml(structured[structured.length - 1][1]),
      stampLine: stamps[stamps.length - 1][1].trim(),
    };
  }
  const fragments = [...text.matchAll(FRAGMENT_RE)];
  if (fragments.length === 0 || stamps.length === 0) return null;
  return {
    fragmentYaml: stripMarkdownFence(fragments[fragments.length - 1][1].trim()),
    stampLine: stamps[stamps.length - 1][1].trim(),
  };
}

// ── W1-T4864: the draft as schema-checked DATA, rendered to YAML by the harness ────────────────
//
// 46 of the 200 terminal nano drafts were YAML that failed to PARSE — a formatting failure of the model's, not a
// judgement failure. Asked for data instead, the model cannot mis-quote a `proof:` or mis-indent a list, and the
// harness owns the one serializer, so a schema-valid draft is parseable by construction.

/** The structured-fragment block. Not global, so `.test` is stateless; the parser matches with a global copy. */
export const FRAGMENT_JSON_RE = /=== FRAGMENT JSON START ===\r?\n([\s\S]*?)\r?\n=== FRAGMENT JSON END ===/;

const LEDGER_ROW_SELECTOR_SCHEMA = { step: { type: "string", minLength: 1 }, match: { type: "object" }, has: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } } as const;

/** The JSON schema the draft's structured form is requested against (and {@link validateDraftFragmentData} enforces). */
export const INBOX_DRAFT_FRAGMENT_SCHEMA = {
  type: "array",
  minItems: 1,
  items: {
    type: "object",
    required: ["id", "title", "repo", "depends_on", "type", "verify", "risk", "status", "attempts", "files", "acceptance", "origin"],
    properties: {
      id: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1 },
      repo: { type: "string", minLength: 1 },
      depends_on: { type: "array", items: { type: "string" } },
      type: { enum: [...TASK_TYPES] },
      verify: { type: "string", minLength: 1 },
      risk: { type: "string", minLength: 1 },
      status: { type: "string", minLength: 1 },
      attempts: { type: "integer", minimum: 0 },
      files: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
      acceptance: {
        type: "array",
        minItems: 1,
        items: { type: "object", required: ["claim", "proof"], properties: { claim: { type: "string", minLength: 1 }, proof: { type: "string", minLength: 1 },
          kind: { enum: ["guard"] } } },
      },
      origin: { type: "string", minLength: 1 },
      design: { type: "string", minLength: 1 },
      ledger_evidence: {
        type: "object",
        required: ["window_days"],
        properties: {
          steps: { type: "array", items: { type: "string", minLength: 1 } },
          step_pattern: { type: "string", minLength: 1 },
          run_ids: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
          window_days: { type: "integer", minimum: 1 },
        },
      },
      after_check: { type: "object", required: ["step"], properties: { ...LEDGER_ROW_SELECTOR_SCHEMA, appears_when: { type: "object", required: ["step"], properties: LEDGER_ROW_SELECTOR_SCHEMA } } },
    },
    // An implement task without a design always fails invariantSlugViolations, so requiring it here refuses no draft the
    // lint would have passed; other types keep design optional, as the linter does.
    if: { properties: { type: { const: "implement" } } },
    then: { required: ["design"] },
  },
} as const;

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Every way `data` departs from {@link INBOX_DRAFT_FRAGMENT_SCHEMA}; empty means schema-valid. Extra fields are allowed. */
export function validateDraftFragmentData(data: unknown): string[] {
  if (!Array.isArray(data)) return ["the fragment must be a JSON array of task objects"];
  if (data.length === 0) return ["the fragment must carry at least one task"];
  const errors: string[] = [];
  data.forEach((task, i) => {
    const at = `task[${i}]`;
    if (typeof task !== "object" || task === null || Array.isArray(task)) {
      errors.push(`${at} must be an object`);
      return;
    }
    const t = task as Record<string, unknown>;
    for (const key of ["id", "title", "repo", "verify", "risk", "status", "origin"]) {
      if (!isNonEmptyString(t[key])) errors.push(`${at}.${key} must be a non-empty string`);
    }
    if (!(TASK_TYPES as readonly unknown[]).includes(t.type)) errors.push(`${at}.type must be one of ${TASK_TYPES.join("|")}`);
    if (t.type === "implement" && !isNonEmptyString(t.design)) errors.push(`${at}.design must be a non-empty string for an implement task`);
    if (!Number.isInteger(t.attempts) || (t.attempts as number) < 0) errors.push(`${at}.attempts must be a non-negative integer`);
    if (!Array.isArray(t.depends_on) || !t.depends_on.every((d) => typeof d === "string")) errors.push(`${at}.depends_on must be an array of strings`);
    if (!Array.isArray(t.files) || t.files.length === 0 || !t.files.every(isNonEmptyString)) errors.push(`${at}.files must be a non-empty array of non-empty strings`);
    if (!Array.isArray(t.acceptance) || t.acceptance.length === 0) {
      errors.push(`${at}.acceptance must be a non-empty array of {claim, proof}`);
    } else {
      t.acceptance.forEach((c, j) => {
        const rec = typeof c === "object" && c !== null ? (c as Record<string, unknown>) : undefined;
        if (!rec || !isNonEmptyString(rec.claim) || !isNonEmptyString(rec.proof)) errors.push(`${at}.acceptance[${j}] must carry a non-empty string claim and proof`);
        else if (rec.kind !== undefined && rec.kind !== "guard") errors.push(`${at}.acceptance[${j}].kind must be "guard" or absent`);
      });
    }
  });
  return errors;
}

/** Render schema-valid fragment data to the YAML the plan parser reads. THROWS on data that is not schema-valid: the
 *  guarantee is "valid in, parseable out", never a best-effort dump of something the schema refused. */
export function renderDraftFragmentYaml(data: unknown): string {
  const errors = validateDraftFragmentData(data);
  if (errors.length > 0) throw new PlanError(`draft fragment data is not schema-valid: ${errors.join("; ")}`);
  return stringifyYaml(data, { lineWidth: 0 }).trimEnd();
}

/** A structured block's text as fragment YAML. Data that is not schema-valid is NOT rendered: its raw text is returned
 *  (JSON is itself YAML), so the ordinary lint reports the real problem and the relint prompt carries it back. */
function fragmentJsonToYaml(raw: string): string {
  const text = raw.trim();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (_err) {
    // Deliberate: unparseable JSON is handed on as-is; `lintDraftedFragment` turns it into a `draft-parse` violation.
    return text;
  }
  return validateDraftFragmentData(data).length === 0 ? renderDraftFragmentYaml(data) : text;
}

// ── The draft rung's INJECTABLE orchestration core (W1-T192) ─────────────────────────────
// CLI and daemon share this loop; the harness supplies the Architect side effect through deps.spawn.

/** One Architect worker call for one proposal's draft prompt; tests inject a fake. Returns the full {@link
 *  WorkerResult} so {@link runDraftRung} logs the same `workerLedgerFields` as every spawn. */
export type DraftWorkerResult = WorkerResult & { requestedModel?: string | null };
export type DraftSpawn = (proposal: Proposal, prompt: string, ctx?: DraftSpawnContext) => Promise<DraftWorkerResult>;

/**
 * W1-T4864: dirty drafts exclude that model on the next ladder attempt (`avoidModels` starts empty).
 * Re-rolling one model cost 3,311 syntheses for 200 terminal drafts; run-task.ts skips failed candidates.
 */
export interface DraftSpawnContext {
  /** 1-based synthesis attempt within this proposal's bounded self-lint. */
  attempt: number;
  /** The models whose draft for this proposal failed lint, in the order they were tried. */
  avoidModels: readonly string[];
  /** Report the request before awaiting the worker, so a rejected spawn retains its model. */
  onRequestedModel?: (model: string | null) => void;
  /** Read the whole-run fit after routing, before the selected cash adapter runs. */
  cashFit?: (input: Omit<CashDraftFitInput, "expectedRequests">) => CashDraftFit;
  paidCashDeployments?: readonly string[];
  cashRetry?: { prompt: string; avoidModels: readonly string[] };
  onCashFallback?: (deployment: string, result: WorkerResult, reason?: string) => void;
}

interface DraftRelint {
  from: string | null;
  violations: string[];
  prompt: string;
}

/** Resume the refused spawn under the same proposal generation. Exclude deployments already paid for this attempt. */
interface DraftCashResume {
  generation: string;
  attempt: number;
  paidDeployments: string[];
  avoidModels: string[];
  relint?: DraftRelint;
}

export type DraftCashResumes = Record<string, DraftCashResume>;

function draftCashResumesPath(stateDir: string): string {
  return join(stateDir, "inbox-draft-cash-resumes.json");
}

export function readDraftCashResumes(stateDir: string): DraftCashResumes {
  const path = draftCashResumesPath(stateDir);
  const raw = readFileIfExists(path);
  if (raw === undefined) return {};
  const resumes = JSON.parse(raw) as DraftCashResumes;
  if (!resumes || typeof resumes !== "object" || Array.isArray(resumes)) throw new Error(`invalid draft object at ${path}`);
  return resumes;
}

export interface DraftRungDeps {
  causalScope?: InboxCausalScope;
  repoFacts?: DraftRepoFacts;
  clock?: Clock;
  spawn: DraftSpawn;
  /** One optional subscription attempt after a failed draft. */
  escalate?: (proposal: Proposal, prompt: string, reason: "dirty-lint" | "fragment-contract" | "allowance-unreadable") => Promise<DraftWorkerResult | undefined>;
  lane?: DraftLaneIdentity;
  cashFit?: (input: CashDraftFitInput) => CashDraftFit;
  cashResumes?: DraftCashResumes;
  /** `false` lints each draft as the model wrote it (the `state/DRAFT_AUTOFIX_OFF` kill switch); absent repairs. */
  draftAutofix?: boolean;
  /** {@link hostInboxDraftIndexMode}'s answer; absent here is "full", the index every open task appears in. */
  indexMode?: InboxDraftIndexMode;
  /** config.json `inboxDraftTopK`: the shortlist's scored rows under "topk", and the k the recall row measures in
   *  both modes; absent is {@link DEFAULT_DEPENDS_ON_SHORTLIST_K}. */
  topK?: number;
  /** `state/DRAFT_RETRY_FULL_INDEX` is present: a redraft repeats the first prompt's full index. */
  retryFullIndex?: boolean;
  log: (step: string, extra?: Record<string, unknown>) => void;
}

/** One proposal's draft-rung outcome — `ok: true` carries the candidate to cache; `ok: false` names why, whether
 *  malformed output or a spawn-level exception, without ever throwing. */
export type DraftRungOutcome =
  | { proposalId: string; ok: true; candidate: DraftedCandidate; snapshot?: InboxDraftSnapshot }
  /** W1-T2564: `refused` marks a run the ACCOUNT turned away, as distinct from a run that happened and failed. That
   *  decides whether a {@link DraftAttemptCache} key is written, and keying a refusal retires work that never ran.
   *  Why: the 267-of-353 measurement — docs/forensics/inbox.md. */
  | { proposalId: string; ok: false; error: string; refused?: { matched: string; resetsAtMs?: number };
      cashDeferred?: true; cashResume?: DraftCashResume; snapshot?: InboxDraftSnapshot };

export interface InboxDraftSnapshot {
  repository: string;
  generation: string;
  completionId: string;
  proposal: Proposal;
  inputs: InboxInputReference[];
}

export interface InboxDraftCompletion {
  snapshot: InboxDraftSnapshot;
  lintClean: boolean;
  violations: string[];
  modelFields?: ReturnType<typeof draftModelFields>;
}

/** Content is a generation guard, NEVER an operator input identity. */
export function inboxDraftGeneration(proposal: Proposal): string {
  const canonical = JSON.stringify(proposal, (_key, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    return value;
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function draftSnapshotInputs(proposal: Proposal, scope: InboxCausalScope): InboxInputReference[] {
  const active = (proposal.reframeHistory ?? []).filter(round => !round.retracted);
  const counts = new Map<string, number>();
  for (const round of active) if (round.input) counts.set(round.input.id, (counts.get(round.input.id) ?? 0) + 1);
  return active.flatMap(round => verifiedInboxInput(round.input, scope, proposal.id, round.feedback) && counts.get(round.input.id) === 1
    ? [{ ...round.input }] : []);
}

/** Clone BEFORE any provider await, including before slower batch lanes start. */
export function captureInboxDraftSnapshot(proposal: Proposal, scope: InboxCausalScope): InboxDraftSnapshot {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope.repository)) throw new Error("draft snapshot requires verified repository scope");
  const captured = structuredClone(proposal);
  return { repository: scope.repository, generation: inboxDraftGeneration(captured), completionId: randomUUID(),
    proposal: captured, inputs: draftSnapshotInputs(captured, scope) };
}

function validDraftSnapshot(snapshot: InboxDraftSnapshot, scope: InboxCausalScope): boolean {
  return snapshot?.repository === scope.repository && typeof snapshot.completionId === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(snapshot.completionId) &&
    typeof snapshot.proposal?.id === "string" && Array.isArray(snapshot.proposal.evidenceAnchors) &&
    (snapshot.proposal.reframeHistory === undefined || Array.isArray(snapshot.proposal.reframeHistory)) &&
    snapshot.generation === inboxDraftGeneration(snapshot.proposal) && Array.isArray(snapshot.inputs) &&
    JSON.stringify(snapshot.inputs) === JSON.stringify(draftSnapshotInputs(snapshot.proposal, scope));
}

/** Only pending publication lives here. Clean receipts also enter the durable selection index. */
interface DraftCompletionOutboxEntry { completion: InboxDraftCompletion; adopted: boolean }

type DraftOutcomeCommitOpts = {
  stateDir: string;
  scope: InboxCausalScope;
  snapshots: InboxDraftSnapshot[];
  outcomes: DraftRungOutcome[];
  lane?: DraftLaneIdentity;
  log: (step: string, extra?: Record<string, unknown>) => void;
};

export function commitInboxDraftOutcomes(opts: DraftOutcomeCommitOpts): void {
  const commit = draftOutcomeCommit(opts);
  if (commit) updateProposalRegistry(join(opts.stateDir, "inbox-proposals.json"), commit);
}

/** The draft rung's post-batch commit: waits off the event loop for `maxWaitMs`, else throws ProposalRegistryBusyError. */
export async function commitInboxDraftOutcomesAsync(opts: DraftOutcomeCommitOpts & { maxWaitMs: number }): Promise<void> {
  const commit = draftOutcomeCommit(opts);
  if (commit) await updateProposalRegistryAsync(join(opts.stateDir, "inbox-proposals.json"), commit, { maxWaitMs: opts.maxWaitMs });
}

function draftOutcomeCommit(opts: DraftOutcomeCommitOpts): ((current: Proposal[]) => null) | undefined {
  const draftsPath = join(opts.stateDir, "inbox-drafts.json"),
    attemptsPath = join(opts.stateDir, "inbox-draft-attempts.json"), outboxPath = join(opts.stateDir, "inbox-draft-completions.json");
  // Strictly parse existing files. A corrupt store is not an empty successful observation.
  const readObject = (path: string): Record<string, unknown> => {
    let raw: string;
    try { raw = fs.readFileSync(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid draft object at ${path}`);
    return value as Record<string, unknown>;
  };
  // Idle recovery must not synchronously scan every shard. Pending receipts are re-read under lock.
  if (opts.outcomes.length === 0 && Object.keys(readObject(outboxPath)).length === 0) return undefined;
  return current => {
    const drafts = readObject(draftsPath) as DraftCache, attempts = opts.lane ? parseDraftAttemptCache(readFileIfExists(attemptsPath)) : {},
      outbox = readObject(outboxPath) as Record<string, DraftCompletionOutboxEntry>;
    const cashResumes = opts.lane ? readDraftCashResumes(opts.stateDir) : undefined;
    const saveOutbox = () => writeAtomic(outboxPath, JSON.stringify(outbox));
    const flush = () => {
      for (const [id, record] of Object.entries(outbox)) {
        const completion = record?.completion, snapshot = completion?.snapshot;
        if (!snapshot || !validDraftSnapshot(snapshot, opts.scope) || id !== snapshot.completionId ||
          typeof record.adopted !== "boolean" || typeof completion.lintClean !== "boolean" ||
          !Array.isArray(completion.violations) || !completion.violations.every(v => typeof v === "string")) throw new Error("invalid scoped draft completion receipt");
        if (!record.adopted) {
          // A crash between cache commit and receipt advancement can resume only from the exact cached identity.
          if (drafts[snapshot.proposal.id]?.completion?.snapshot.completionId !== id) continue;
          record.adopted = true; saveOutbox();
        }
        const receipt = { ts: systemClock.iso(), proposal_id: snapshot.proposal.id, draft_input_key: draftInputKey(snapshot.proposal),
          repository: snapshot.repository, completion_id: id,
          ...(completion.modelFields ?? draftModelFields()),
          consumed_inputs: snapshot.inputs, cache_adopted: true, lint_clean: completion.lintClean, unresolved_violations: completion.violations };
        opts.log("inbox.drafted", receipt);
        delete outbox[id]; saveOutbox();
        if (completion.lintClean) retainDraftReceipts(opts.stateDir, snapshot.repository,
          [{ step: "inbox.drafted", ...receipt }], opts.log, true);
      }
    };
    flush();
    const expected = new Map(opts.snapshots.map(snapshot => [snapshot.proposal.id, snapshot]));
    if (expected.size !== opts.snapshots.length) throw new Error("ambiguous proposal generation in draft batch");
    for (const outcome of opts.outcomes) {
      const snapshot = expected.get(outcome.proposalId), matches = current.filter(proposal => proposal.id === outcome.proposalId);
      if (!snapshot || !validDraftSnapshot(snapshot, opts.scope) || matches.length !== 1 || inboxDraftGeneration(matches[0]) !== snapshot.generation) continue;
      if (outcome.snapshot && (!validDraftSnapshot(outcome.snapshot, opts.scope) || outcome.snapshot.generation !== snapshot.generation)) continue;
      if (cashResumes && !outcome.ok && outcome.cashResume?.generation === snapshot.generation) {
        cashResumes[outcome.proposalId] = outcome.cashResume;
        writeAtomic(draftCashResumesPath(opts.stateDir), JSON.stringify(cashResumes));
      }
      if (outcome.ok) {
        if (outcome.candidate.proposalId !== outcome.proposalId || outcome.candidate.anchorFingerprint !== anchorFingerprint(snapshot.proposal.evidenceAnchors)) throw new Error("draft outcome names a foreign proposal or anchor set");
        const completion = outcome.candidate.completion;
        if (completion && (!outcome.snapshot || completion.snapshot.completionId !== outcome.snapshot.completionId ||
          !validDraftSnapshot(completion.snapshot, opts.scope) || completion.snapshot.generation !== snapshot.generation)) throw new Error("draft candidate has a foreign completion");
        if (completion && drafts[outcome.proposalId]?.completion?.snapshot.completionId === completion.snapshot.completionId) continue;
        if (completion) { outbox[completion.snapshot.completionId] = { completion, adopted: false }; saveOutbox(); }
        drafts[outcome.proposalId] = outcome.candidate;
      }
      if (opts.lane) {
        if (outcome.ok && outcome.candidate.completion?.lintClean === true) delete attempts[outcome.proposalId];
        else if (outcome.ok ? outcome.candidate.completion?.lintClean === false : !outcome.refused) {
          attempts[outcome.proposalId] = draftAttemptKey(snapshot.proposal, opts.lane);
        }
        writeDraftAttemptPair(draftsPath, attemptsPath, drafts, attempts);
      } else writeAtomic(draftsPath, JSON.stringify(drafts));
      const previousResume = cashResumes?.[outcome.proposalId];
      if (cashResumes && previousResume && (outcome.ok || previousResume.generation !== snapshot.generation)) {
        delete cashResumes[outcome.proposalId];
        writeAtomic(draftCashResumesPath(opts.stateDir), JSON.stringify(cashResumes));
      }
      if (outcome.ok && outcome.candidate.completion) {
        outbox[outcome.candidate.completion.snapshot.completionId].adopted = true; saveOutbox();
      }
    }
    flush();
    return null; // The registry is a fresh locked observation, not a stale whole-registry rewrite.
  };
}

/** cc71f2: the draft rung's own bounded self-lint — the first attempt is the ordinary draft, and
 *  each further attempt carries the prior fragment's violations, so the Architect never re-rolls
 *  blind and never loops unboundedly. */
// impl-FU: re-exported from lib/relint.ts so triage, plan and inbox share ONE bound.
export const MAX_DRAFT_LINT_ATTEMPTS = MAX_RELINT_ATTEMPTS;

/** W1-T4700: the names a task's `repo:` may carry — every fleet-registry instance, the managed set, and `none`
 *  (status.ts's no-repo sentinel). `undefined` on an unreadable registry, which leaves the repo rule silent. */
export function knownPlanRepos(repoRoot: string, observer: SelectedRegistryObserver | undefined = selectedRegistryObserverInContext()): ReadonlySet<string> | undefined {
  return observeSelectedRegistrySync(observer, "inbox-discovery", { instanceName: undefined }, () => {
  const text = readInstanceRegistryText(repoRoot);
  if (text === undefined) return undefined;
  try {
    const names = parseInstanceRegistry(text).instances.map((i) => i.repo.slice(i.repo.indexOf("/") + 1));
    return new Set(["none", ...names, ...loadManagedRepos(repoRoot).map((r) => r.repo)]);
  } catch {
    // Deliberate skip: a malformed registry or managed-repos file names no repos, so the rule refuses none.
    return undefined;
  }
  });
}

const HARNESS_ROOT = fileURLToPath(new URL("../../", import.meta.url));

// W1-T5660: reject placeholder drafts without changing lint rules for inherited plan shards.
function draftPlaceholderViolations(
  task: import("./plan.js").Task,
  directoryExists: (path: string) => boolean,
): DraftLintViolation[] {
  const out: DraftLintViolation[] = [];
  const block = (check: string, message: string) => out.push({ check, severity: "block", message: `${task.id}: ${message}` });
  const titleIds = task.title.match(/\b(?:W\d+-T\d+|NEW-\d+)\b/g) ?? [];
  if (titleIds.some((id) => id === task.id || id.startsWith("NEW-"))) {
    block("draft-placeholder-title", "title must describe the work without naming its own id or a NEW-n placeholder");
  }
  for (const criterion of task.acceptance ?? []) {
    const label = /^unit test:\s*(.+)$/i.exec(criterion.proof.trim())?.[1].trim();
    if (label && /^\S*\/\S*\.[A-Za-z0-9]+$/.test(label) && !label.startsWith("test/")) {
      block("draft-path-proof", `unit-test path ${JSON.stringify(label)} must be under test/`);
    }
  }
  const aimedElsewhere = task.repo !== undefined && task.repo !== "none" && task.repo !== "remudero"; // W1-T5890: top dir, this repo only
  const creates = draftCreatedPaths(task);
  for (const path of aimedElsewhere ? [] : task.files ?? []) {
    const directory = path.includes("/") ? path.split("/")[0] : ".";
    if (directory !== "." && directory !== "" && !directoryExists(directory) && !creates.has(path)) {
      block("draft-missing-directory", `files entry ${JSON.stringify(path)} names a nonexistent directory ${JSON.stringify(directory)}`);
    }
  }
  if (!["recon", "implement", "diagnose"].includes(task.type)) {
    block("draft-undispatched-type", `type ${JSON.stringify(task.type)} is outside the dispatched draft set (recon, implement, diagnose)`);
  }
  return out;
}

function draftLedgerEvidenceViolations(task: import("./plan.js").Task): DraftLintViolation[] {
  if (!["recon", "diagnose"].includes(task.type) || task.ledger_evidence !== undefined) return [];
  const text = [task.title, task.design ?? "", ...(task.acceptance ?? []).map((criterion) => criterion.claim)].join("\n");
  const readsLedger = new RegExp([
    String.raw`\b(?:ledger\s+(?:rows?|union|window|archives?)|(?:host|fleet|core)\s+ledger|live\s+ledger(?!\s+path)`,
    String.raw`rows?\b[^.;]{0,120}?\bin\s+the\s+ledger|from\s+the\s+ledger|ledger-grep|openLedgerUnion|ledgerRowsFor)\b`,
  ].join("|"), "i");
  if (!readsLedger.test(text)) return [];
  return [{ check: "draft-ledger-evidence-missing", severity: "block",
    message: `${task.id}: this ${task.type} task measures host ledger rows but names none. A worker cannot read the state directory, ` +
      `so add \`${LEDGER_EVIDENCE_FORM}\`; the dispatch ` +
      "extracts those rows into the worker's checkout before it starts" }];
}

// W1-T5827: the executor's `grep:` split (review.ts DIALECT_GREP_PATH_RE) — the pattern is everything before the last
// ` in <path>`, so `grep: "x" not found in f.md` greps for the literal `"x" not found`, which no file holds.
/** A drafted `grep:` proof written as an absence can never pass: refuse it, drafts only. The patterns are
 *  function-local on purpose: the negative-reachability ratchet counts module-scope `_RE` validators. */
function draftAbsenceProofViolations(task: import("./plan.js").Task): DraftLintViolation[] {
  const splitPattern = /^(.*?)\s+in\s+(\S*[./*]\S*)$/i;
  const out: DraftLintViolation[] = [];
  for (const [i, criterion] of (task.acceptance ?? []).entries()) {
    const proof = typeof criterion.proof === "string" ? criterion.proof.trim() : "";
    const body = /^grep:\s*([\s\S]*)$/i.exec(proof)?.[1];
    if (body === undefined) continue;
    const pattern = (splitPattern.exec(body.trim())?.[1] ?? "").trim();
    if (grepPatternReadsAsAbsence(pattern)) {
      out.push({
        check: "draft-absence-proof",
        severity: "block",
        message:
          `${task.id}: criterion ${i + 1} proof ${JSON.stringify(proof.slice(0, 90))} is an absence written as a grep — ` +
          `the executor greps for the literal ${JSON.stringify(pattern.slice(0, 70))}, which no file holds, so it can never pass. ` +
          "State the change as a positive proof: a unit test, or a grep for the replacement text",
      });
    }
  }
  return out;
}

function draftResolvingProofViolations(task: import("./plan.js").Task, baseTestTitles: () => readonly string[]): DraftLintViolation[] {
  if (task.repo !== undefined && task.repo !== "none" && task.repo !== "remudero") return []; // its proofs run in that repo's tests
  const out: DraftLintViolation[] = [];
  for (const [i, criterion] of (task.acceptance ?? []).entries()) {
    const label = /^unit test:\s*(.+)$/i.exec(String(criterion.proof ?? "").trim())?.[1].trim();
    if (!label || /^\S*\/\S*\.[A-Za-z0-9]+$/.test(label)) continue; // a test-file path proof runs its whole file
    const held = baseTestTitles().find((title) => title.includes(label)); // W1-T16813: review's escaped name filter
    if (held !== undefined) out.push({ check: "draft-proof-already-resolves", severity: "block",
      message: `${task.id}: criterion ${i + 1} proof ${JSON.stringify(criterion.proof.trim())} names the existing test ${JSON.stringify(held)} ` +
        "in test/, so it passes at origin/main and shows nothing about this task, kind: guard and invariant criteria included. " +
        `Title the test the task adds "${task.id} criterion ${i + 1}: <what it proves>"` });
  }
  return out;
}

export const DRAFT_FILING_LINT_OPTIONS = Object.freeze({
  riskTransition: Object.freeze({ baseTask: undefined }),
  proofSelfPath: "block",
} as const);

/** W1-T9039: what `lint-plan --base` reads off the checkout a task lands in. */
export interface DraftRepoFacts {
  pathIsDirectory?: (repoRelPath: string) => boolean;
  pathExistsAtBase?: (repoRelPath: string) => boolean;
  moduleExists: (repoRelPath: string) => boolean;
  readGrepProofFile: (repoRelPath: string) => string | undefined;
  baseTestTitles?: () => readonly string[]; // W1-T16813: every literal test title in test/**/*.test.ts
}

function testDirectoryTitles(root: string): string[] {
  const dir = resolvePath(root, "test");
  let entries: string[];
  try {
    entries = fs.readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch {
    return []; // no test/ tree: no title can resolve
  }
  const titles: string[] = [];
  for (const rel of entries) {
    if (!rel.endsWith(".test.ts")) continue;
    try {
      titles.push(...literalTestTitlesIn(fs.readFileSync(join(dir, rel), "utf8")));
    } catch {
      continue; // a directory or an unreadable file holds no title
    }
  }
  return titles;
}

/** W1-T13187: one origin/main listing per commit (files and their parent directories), not a git process per path. */
export function checkoutRepoFacts(root: string, git: (root: string, args: readonly string[], opts: { maxBuffer: number }) => string = hostWorktreeGit): DraftRepoFacts {
  let held: { sha: string; paths: ReadonlySet<string> } | undefined;
  let titles: { sha: string | undefined; list: readonly string[] } | undefined;
  const basePaths = (): ReadonlySet<string> => {
    const sha = readOriginMainSha(root);
    if (sha !== undefined && held?.sha === sha) return held.paths;
    const paths = new Set<string>();
    for (const file of git(root, ["ls-tree", "-r", "-z", "--name-only", sha ?? "origin/main"], { maxBuffer: 64 * 1024 * 1024 }).split("\0")) {
      for (let cut = file.length; cut > 0; cut = file.lastIndexOf("/", cut - 1)) paths.add(file.slice(0, cut));
    }
    if (sha !== undefined) held = { sha, paths };
    return paths;
  };
  return {
    pathIsDirectory: (path) => fs.statSync(resolvePath(root, path), { throwIfNoEntry: false })?.isDirectory() === true,
    pathExistsAtBase: (path) => fs.existsSync(resolvePath(root, ".git")) && basePaths().has(path),
    moduleExists: (path) => fs.existsSync(resolvePath(root, path)),
    baseTestTitles: () => {
      const sha = readOriginMainSha(root);
      if (titles === undefined || titles.sha !== sha) titles = { sha, list: testDirectoryTitles(root) };
      return titles.list;
    },
    readGrepProofFile: (path) => {
      try {
        return fs.readFileSync(resolvePath(root, path), "utf8");
      } catch {
        return undefined; // absent or unreadable: no opinion, as `lint-plan --base` reads it
      }
    },
  };
}

const HARNESS_FACTS = checkoutRepoFacts(HARNESS_ROOT);

function draftCreatedPaths(task: import("./plan.js").Task): Set<string> {
  return new Set(designCreatedPaths(task.design));
}

/** W1-T9875: the path a draft's slug-named new test belongs at, computed by placeTest from the src modules it declares. */
function draftExpectedTestPath(files: readonly string[], slug: string): string {
  const placed = placeTest({ imports: placementImports(files), name: slug, kind: "unit" }, placementSubsystemMap());
  return `test/${placed.folder}/${slug}.test.ts`;
}

function draftMissingPathViolations(task: import("./plan.js").Task, facts: DraftRepoFacts): DraftLintViolation[] {
  const slug = draftShardSlug(task.title);
  const creates = draftCreatedPaths(task);
  const expected = draftExpectedTestPath(task.files ?? [], slug);
  const missing = missingDeclaredPaths(task, { pathExists: facts.moduleExists, pathExistsAtBase: facts.pathExistsAtBase },
    (path) => path === expected || creates.has(path));
  const out: DraftLintViolation[] = missing.map((path) => ({ check: "draft-path-missing", severity: "block",
    message: `${task.id}: files path ${JSON.stringify(path)} exists in neither the checkout nor origin/main; use an existing path, the slug-named test at ${JSON.stringify(expected)}, or a CREATES: declaration` }));
  // A NEW test lands in its computed folder, whether the slug names it or a CREATES: line does; an existing one keeps its path.
  for (const path of task.files ?? []) {
    if (!/^test\/[\w./-]+\.test\.[mc]?[jt]s$/.test(path) || isPlacedTestPath(path)) continue;
    if (facts.moduleExists(path) || facts.pathExistsAtBase?.(path) === true) continue;
    out.push({ check: "draft-test-unplaced", severity: "block",
      message: `${task.id}: new test ${JSON.stringify(path)} sits directly under test/ or in a folder scripts/test-placement/subsystem-map.json does not name; a new test goes in the folder placeTest computes (here ${JSON.stringify(expected)}; \`rmd test-place\` prints it for an existing test)` });
  }
  return out;
}

/** W1-T9307: a call-site-shaped proof (`grep: <sym>( in src/<x>.ts`) must name a caller the tree HOLDS. A path absent from
 *  the checkout, or declared on a `CREATES:` line, is a module under test and never evidence the program reaches it. */
function draftCallSiteAbsentViolations(task: import("./plan.js").Task, facts: DraftRepoFacts): DraftLintViolation[] {
  const creates = draftCreatedPaths(task);
  const out: DraftLintViolation[] = [];
  for (const criterion of task.acceptance ?? []) {
    const m = /^grep:\s*(.+?)\s+in\s+(\S+)\s*$/i.exec(String(criterion.proof ?? "").trim());
    if (!m || !m[1].includes("(")) continue;
    const path = m[2];
    if (!path.startsWith("src/") || !path.endsWith(".ts") || path.includes("*")) continue;
    const created = creates.has(path);
    if (!created && facts.moduleExists(path)) continue;
    out.push({ check: "draft-call-site-absent", severity: "block",
      message: `${task.id}: call-site proof ${JSON.stringify(criterion.proof)} names ${JSON.stringify(path)}, which ${created ? "is declared on a CREATES: line" : "the tree does not hold"}; a new file is never the caller. Name an existing src file that already calls the symbol, or drop the claim — never invent a caller file or add one to files:` });
  }
  return out;
}

/** W1-T9327: the stem `plan/tasks.d/<id>-<stem>.yaml` carries for a task titled `title`, or "" for a title that
 *  slugs to nothing. The shard writer and every draft lint read this ONE derivation, so a draft is sized under the slug
 *  its approve will mint. The cap is the SHARD convention's; the trailing-hyphen trim is this writer's own, since `slug`
 *  strips edges BEFORE slicing and a cut can land on a separator. */
export function draftShardSlug(title: string): string {
  return kebabSlug((title ?? "").replace(/^["']|["']$/g, ""), SHARD_SLUG_MAX_LEN).replace(/-+$/, "");
}

/** W1-T9327: `opts` with the task's minted shard slug as `duplicateSlug`, as the push preflight sizes the written shard.
 *  A task with no title keeps the unknown-slug behaviour, as the writer files it under its id alone. */
function draftSizingOptions(opts: LintOpts, task: import("./plan.js").Task): LintOpts {
  const slug = draftShardSlug(task.title);
  return task.title?.trim() && slug ? { ...opts, duplicateSlug: slug } : opts;
}

function draftGrepTargetReader(pathExists: DraftRepoFacts["moduleExists"], isDirectory: DraftRepoFacts["pathIsDirectory"]): LintOpts["grepProofTargetKind"] {
  if (!isDirectory) return undefined;
  return (path) => {
    if (path.endsWith("/") || isDirectory(path)) return "directory";
    return pathExists(path) ? "file" : (path.split("/").pop() ?? "").includes(".") ? undefined : "absent";
  };
}

/** W1-T9039: every floor lints a drafted task as the push floor lints a task its diff adds. */
export function draftFilingLintOptions(facts: DraftRepoFacts, knownRepos?: ReadonlySet<string>): LintOpts {
  // W1-T14310: a drafted task is new, so the preflight asks it for its design-invariant declaration. `addedTaskIds` is
  // deliberately not set: a draft's `NEW-n` placeholder is minted at approve, and the option would refuse every draft.
  return { ...DRAFT_FILING_LINT_OPTIONS, requireDesignInvariantDeclaration: true, blockedDisposition: { baseTask: undefined }, baseAcceptance: [],
    moduleExists: facts.moduleExists, readGrepProofFile: facts.readGrepProofFile, knownRepos,
    grepProofTargetKind: draftGrepTargetReader(facts.moduleExists, facts.pathIsDirectory),
  };
}

/** The priority an operator-approved ratification files at when its draft names none. Dispatch sorts ascending and
 *  reads a missing priority as +Infinity, so an unstamped filing always ran last. 1 sits inside the 0.4..4 band most
 *  queued tasks use. */
export const RATIFIED_TASK_DEFAULT_PRIORITY = 1;

/** Give every drafted task that names no `priority` the {@link RATIFIED_TASK_DEFAULT_PRIORITY}, inserted as its own
 *  line right after the task's `id`, so no other byte of the draft moves. A priority the draft states is kept. A
 *  fragment that does not parse as a sequence comes back unchanged, for the lint that follows to refuse. */
export function stampDraftedPriority(fragmentYaml: string, priority: number = RATIFIED_TASK_DEFAULT_PRIORITY): string {
  const document = parseDocument(fragmentYaml);
  if (document.errors.length > 0 || !isSeq(document.contents)) return fragmentYaml;
  const inserts: Array<{ at: number; text: string }> = [];
  for (const node of document.contents.items) {
    if (!isMap(node) || node.has("priority")) continue;
    const first = node.items[0];
    const keyRange = isNode(first?.key) ? first.key.range : undefined;
    const valueRange = isNode(first?.value) ? first.value.range : undefined;
    if (!keyRange || !valueRange) continue;
    const lineStart = fragmentYaml.lastIndexOf("\n", keyRange[0] - 1) + 1;
    const indent = " ".repeat(keyRange[0] - lineStart);
    const lineEnd = fragmentYaml.indexOf("\n", valueRange[1]);
    if (lineEnd < 0) inserts.push({ at: fragmentYaml.length, text: `\n${indent}priority: ${priority}` });
    else inserts.push({ at: lineEnd + 1, text: `${indent}priority: ${priority}\n` });
  }
  let stamped = fragmentYaml;
  for (const { at, text } of inserts.sort((a, b) => b.at - a.at)) stamped = `${stamped.slice(0, at)}${text}${stamped.slice(at)}`;
  return stamped;
}

/** W1-T9039: a drafted `status: blocked` with no legal retirement is the plan index copied, so the harness queues it. */
export function queueDraftedBlockedTasks(fragmentYaml: string): string {
  const document = parseDocument(fragmentYaml);
  if (document.errors.length > 0 || !isSeq(document.contents)) return fragmentYaml;
  const ranges: number[][] = [];
  for (const node of document.contents.items) {
    const status = isMap(node) ? node.get("status", true) : undefined;
    const retired = isMap(node) && (RETIREMENT_REASONS as readonly unknown[]).includes(node.get("retirement"));
    if (isScalar(status) && String(status.value) === "blocked" && status.range && !retired) ranges.push(status.range);
  }
  let queued = fragmentYaml;
  for (const [start, end] of ranges.sort((a, b) => b[0] - a[0])) queued = `${queued.slice(0, start)}queued${queued.slice(end)}`;
  return queued;
}

/** Lint a drafted fragment exactly as `rmd approve` will: both pass {@link draftFilingLintOptions} (W1-T8714, W1-T9039), a
 *  new task's filing lint. A fragment that does not parse is one block violation, so it drives a redraft. */
export function lintDraftedFragment(
  fragmentYaml: string,
  proposalId: string,
  stampLine?: string,
  knownRepos: ReadonlySet<string> | undefined = knownPlanRepos(HARNESS_ROOT),
  pathExists: (path: string) => boolean = HARNESS_FACTS.moduleExists,
  readGrepProofFile: DraftRepoFacts["readGrepProofFile"] = HARNESS_FACTS.readGrepProofFile,
  pathIsDirectory: (path: string) => boolean = (path) =>
    fs.statSync(resolvePath(HARNESS_ROOT, path), { throwIfNoEntry: false })?.isDirectory() === true,
  pathExistsAtBase: (path: string) => boolean = pathExists === HARNESS_FACTS.moduleExists
    ? HARNESS_FACTS.pathExistsAtBase! : () => false,
  baseTestTitles: () => readonly string[] = pathExists === HARNESS_FACTS.moduleExists ? HARNESS_FACTS.baseTestTitles! : () => [],
): DraftLintViolation[] {
  let tasks;
  try {
    tasks = parseTasksFromYaml(queueDraftedBlockedTasks(fragmentYaml), `inbox draft ${proposalId}`);
  } catch (e) {
    return [{ check: "draft-parse", severity: "block", message: `fragment failed to parse — fix before re-emitting: ${String((e as Error)?.message ?? e)}` }];
  }
  if (tasks.length === 0) return [{ check: "draft-empty", severity: "block", message: EMPTY_DRAFT }];
  const violations: DraftLintViolation[] = [];
  const opts = draftFilingLintOptions({ moduleExists: pathExists, readGrepProofFile, pathIsDirectory }, knownRepos);
  const directory = (path: string): boolean => path.endsWith("/") || pathIsDirectory(path);
  const directoryGuidance = "; name the files the task changes, never a directory";
  for (const task of tasks) {
    violations.push(...draftMissingPathViolations(task, { moduleExists: pathExists, readGrepProofFile, pathExistsAtBase }));
    violations.push(...draftCallSiteAbsentViolations(task, { moduleExists: pathExists, readGrepProofFile, pathExistsAtBase }));
    violations.push(...filingBlockers(lintTask(task, draftSizingOptions(opts, task)).violations, undefined, true));
    violations.push(...planGateProofViolations(task)); // W1-T18828
    violations.push(...draftPlaceholderViolations(task, pathExists));
    violations.push(...draftAbsenceProofViolations(task));
    violations.push(...draftResolvingProofViolations(task, baseTestTitles));
    violations.push(...draftLedgerEvidenceViolations(task));
    for (const path of task.files ?? []) {
      if (directory(path)) violations.push({ check: "draft-directory-files", severity: "block",
        message: `${task.id} files entry ${JSON.stringify(path)} is a directory${directoryGuidance}` });
    }
    // An approval of ANY proposal IS the operator's judgment. A task it files as `verify: human` re-asks the same question,
    // and drain's isDispatchEligible holds it as verify-not-auto until a second release, so the approved work never runs
    // (W1-T13650, 2026-11-18; widened from the parked asks to every proposal by W1-T14659). A task that declares a workflow
    // path is the exception: the fleet App cannot push it, so an operator builds it and `verify: human` is honest.
    if (task.verify === "human" && workflowPaths(task).length === 0) violations.push({
      check: "draft-human-ask-repeated", severity: "block",
      message: `${task.id} is verify: human, but approving ${proposalId} already gives the human judgment; file it verify: auto ` +
        (parkedProposalTaskId(proposalId) !== undefined
          ? "with proofs an agent can run, or RELEASE the parked task when no new work is needed"
          : "with proofs an agent can run, unless it declares a .github/workflows/ path in files:") });
    for (const criterion of task.acceptance ?? []) {
      const path = /^grep:\s*[\s\S]*\s+in\s+(\S+)\s*$/i.exec(criterion.proof.trim())?.[1];
      if (path && directory(path)) violations.push({ check: "draft-directory-grep", severity: "block",
        message: `${task.id} grep proof target ${JSON.stringify(path)} is a directory${directoryGuidance}` });
    }
  }
  if (stampLine !== undefined) {
    violations.push(...stampLineViolations(proposalId, stampLine, tasks.map((t) => t.id)));
    const label = stampLine.startsWith(`- ${proposalId} (`) ? stampLine.slice(proposalId.length + 4).split(")")[0] : "";
    if (/^(?:W\d+-T\d+|NEW-\d+)(?:[\s/,.;–—-]+(?:W\d+-T\d+|NEW-\d+))*$/.test(label.trim())) {
      violations.push({ check: "draft-placeholder-stamp", severity: "block", message: "stamp label must summarize the work, rather than list only task ids" });
    }
  }
  return violations;
}

/** A drafted fragment linted as the rung lints it, after one pass of the repairs its own violations determine. */
export interface RepairedDraftLint {
  fragmentYaml: string;
  violations: DraftLintViolation[];
  /** What the repair changed; empty when the first lint was clean, the repair is off, or nothing could be fixed. */
  repaired: string[];
}

/** Lint a fragment; when dirty, repair ONCE ({@link repairDraftedFragment}, then {@link repairRatificationFragment})
 *  and lint again. A repair raising a check the first lint did not is dropped whole, so it never worsens a draft. */
export function lintDraftedFragmentWithRepair(fragmentYaml: string, proposalId: string, stampLine: string,
  facts?: DraftRepoFacts, autofix = true): RepairedDraftLint {
  const moduleExists = facts?.moduleExists ?? HARNESS_FACTS.moduleExists;
  const atBase = facts?.pathExistsAtBase ?? (moduleExists === HARNESS_FACTS.moduleExists ? HARNESS_FACTS.pathExistsAtBase! : () => false);
  const isDirectory = facts?.pathIsDirectory
    ?? ((path: string) => fs.statSync(resolvePath(HARNESS_ROOT, path), { throwIfNoEntry: false })?.isDirectory() === true);
  const readGrepProofFile = facts?.readGrepProofFile ?? HARNESS_FACTS.readGrepProofFile;
  const titles = facts?.baseTestTitles ?? (moduleExists === HARNESS_FACTS.moduleExists ? HARNESS_FACTS.baseTestTitles! : () => []);
  const lint = (yaml: string) => lintDraftedFragment(yaml, proposalId, stampLine, undefined, moduleExists,
    readGrepProofFile, isDirectory, atBase, titles);
  const first = lint(fragmentYaml);
  if (!autofix || first.length === 0) return { fragmentYaml, violations: first, repaired: [] };
  const fixed = repairDraftedFragment(fragmentYaml, first, {
    pathExists: (path) => moduleExists(path) || atBase(path),
    pathIsDirectory: isDirectory,
    grepProofTargetKind: draftGrepTargetReader(moduleExists, isDirectory),
    expectedTestPath: (title, files) => draftExpectedTestPath(files, draftShardSlug(title)),
  });
  const approved = repairRatificationFragment(fixed.fragmentYaml, proposalId);
  const repairedYaml = approved.ok ? approved.fragmentYaml : fixed.fragmentYaml;
  if (repairedYaml === fragmentYaml) return { fragmentYaml, violations: first, repaired: [] };
  const repaired = [...fixed.repaired, ...(approved.ok && approved.fragmentYaml !== fixed.fragmentYaml ? ["approve-repair"] : [])];
  const second = lint(repairedYaml);
  const raised = new Set(first.map((v) => v.check));
  if (second.some((v) => !raised.has(v.check))) return { fragmentYaml, violations: first, repaired: [] };
  return { fragmentYaml: repairedYaml, violations: second, repaired };
}

/** W1-T9307: for every `[call-site]` violation, the callers the TREE holds (via {@link callSiteCandidates}), so the drafter
 *  — which cannot see the tree — picks a real path or drops the claim. Empty when no call-site violation fired. */
function draftCallSiteCandidateLines(fragmentYaml: string, violations: DraftLintViolation[], root: string): string[] {
  const lines: string[] = [];
  let declared: ReadonlyMap<string, string[]> = new Map();
  try {
    declared = new Map(parseTasksFromYaml(fragmentYaml, "inbox relint").map((t) => [t.id, t.files ?? []]));
  } catch {
    declared = new Map(); // an unparseable fragment is draft-parse's finding; no declared files to offer
  }
  for (const v of violations) {
    if (v.check !== "call-site") continue;
    const taskId = /^task (\S+) adds /.exec(v.message)?.[1];
    for (const m of v.message.matchAll(/new exported value (\S+) in (\S+?)(?:,|\s+but\b)/g)) {
      const found = callSiteCandidates(root, m[1], { exclude: m[2] });
      lines.push(found.length > 0
        ? `Existing src files that already call ${m[1]}( — name ONE of these in the call-site proof: ${found.join(", ")}`
        : `No existing src file calls ${m[1]}( — remove the claim (and the src path from files: if the task adds no src module); do NOT invent a caller file.`);
    }
    for (const m of v.message.matchAll(/new module (\S+?)(?:,|\s+but\b)/g)) {
      const found = callSiteCandidates(root, undefined, { exclude: m[1], declared: taskId ? declared.get(taskId) : undefined });
      lines.push(found.length > 0
        ? `Existing declared src files you may name as the caller of ${m[1]}: ${found.join(", ")}`
        : `No existing src file is declared that could call ${m[1]} — drop the call-site claim and remove ${m[1]} from files: if the task adds no src module; do NOT invent a caller file.`);
    }
  }
  return lines.length > 0 ? [...lines, ""] : [];
}

/** The redraft prompt: the failed fragment + its violations + the Rule-19 resolution doctrine (the #588 merits test),
 *  so the Architect fixes the SPECIFIC failures rather than re-rolling. */
export function inboxDraftRelintPrompt(proposal: Proposal, fragmentYaml: string, violations: DraftLintViolation[], root: string = HARNESS_ROOT): string {
  return [
    `Your drafted plan fragment for ${proposal.id} FAILED the plan's own linter (rmd lint-plan) and CANNOT be cached as-is. Fix EVERY blocking violation below, then re-emit the COMPLETE corrected fragment + one-line summary between the SAME literal markers as before:`,
    "",
    // W1-T4442: a redraft carries no copy of the original draft prompt, so the ONLY place it can
    // see the literal marker text it must reproduce is HERE. Naming "the FRAGMENT/STAMP marker
    // format" in prose was not enough — 3-of-3 attempt-2 rows measured 2026-09-24 answered in
    // prose instead, because they had no marker to copy.
    "=== FRAGMENT START ===",
    "<the corrected tasks.yaml entries as YAML — a list of task mappings>",
    "=== FRAGMENT END ===",
    "STAMP: <the corrected one-line summary>",
    "The harness supplies the proposal id, UTC date and fragment task ids; the summary has no dates, times or ids.",
    "",
    ...relintGuidanceLines(violations),
    "",
    ...draftCallSiteCandidateLines(fragmentYaml, violations, root),
    "The fragment you must fix:",
    fragmentYaml,
  ].join("\n");
}

/** The model a draft's worker ran on: the routed deployment when the provider resolved one, else the configured model. */
function draftWorkerModel(worker: WorkerResult): string | null {
  return worker.routedModel ?? worker.model ?? null;
}

function draftModelFields(worker?: DraftWorkerResult, requestedModel?: string | null) {
  return { requested_model: worker?.requestedModel ?? requestedModel ?? null, served_model: worker?.servedModel ?? null,
    ...(worker?.servedModel == null ? { served_model_reason: worker?.servedModelReason ??
      "the provider reported no served model for this call" } : {}) };
}

const CASH_DRAFT_REQUEST_HISTORY = new Map<string, number[]>();

/** The median request count of the lane's last 20 cash draft attempts, rounded up. */
function expectedCashDraftRequests(history: readonly number[]): number {
  if (history.length === 0) return 2;
  const sorted = [...history].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Math.ceil((sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[middle]!) / 2);
}

function observeCashDraftRequests(history: number[], worker: DraftWorkerResult): void {
  const requests = (worker.requestEfforts ?? []).reduce((total, row) => total + row.requests, 0);
  if (requests <= 0) return;
  history.push(requests);
  if (history.length > 20) history.shift();
}

function draftHasPaidCashWork(result: WorkerResult): boolean {
  return result.provider === "cash" && (result.costUsd > 0 || (result.budgetHeldUsd ?? 0) > 0);
}

/** Independent proposals run concurrently up to {@link DAEMON_DRAFT_BATCH_CAP}. Each proposal's
 *  projection, spawn and parse failures are caught within that proposal. */
export async function runDraftRung(toDraft: Proposal[], currentPlanText: DraftPlan, deps: DraftRungDeps, runId: string): Promise<DraftRungOutcome[]> {
  const captured = toDraft.map(proposal => ({ proposal: structuredClone(proposal),
    snapshot: deps.causalScope ? captureInboxDraftSnapshot(proposal, deps.causalScope) : undefined }));
  let planRows: ProjectedPlanRow[] | undefined;
  const cashFit = deps.cashFit;
  const lane = cashFit && deps.lane ? draftLaneFingerprint(deps.lane) : undefined;
  const requestHistory = (lane === undefined ? undefined : CASH_DRAFT_REQUEST_HISTORY.get(lane)) ?? [];
  if (lane !== undefined) CASH_DRAFT_REQUEST_HISTORY.set(lane, requestHistory);
  const accounts: DraftAccounts = new Map();
  const log: DraftRungDeps["log"] = (step, extra) => { observeDraftAccount(accounts, step, extra); deps.log(step, extra); };
  const draftOne = async (proposal: Proposal, snapshot?: InboxDraftSnapshot): Promise<DraftRungOutcome> => {
    const parseCounting = (result: WorkerResult, model: string): ParsedDraft | null => {
      try {
        return parseDraftedCandidate(workerTranscript(result), proposal, currentPlanText);
      } catch (error) {
        if (!result.usageRefusal) missDraftContract(accounts, proposal.id, result, model, "malformed");
        throw error;
      }
    };
    // ONE repair pass per answer, before its violations spend a redraft; a fully repaired draft caches as a clean one.
    const lintAndRepair = (draft: ParsedDraft, attempt: number): { parsed: ParsedDraft; violations: DraftLintViolation[] } => {
      if (draft.releaseTaskId) return { parsed: draft, violations: [] };
      const linted = lintDraftedFragmentWithRepair(draft.fragmentYaml, proposal.id, draft.stampLine, deps.repoFacts, deps.draftAutofix !== false);
      if (proposal.filingRefusal && sameFragment(linted.fragmentYaml, proposal.filingRefusal.fragmentYaml)) {
        linted.violations.push({ check: DRAFT_UNCHANGED, severity: "block",
          message: `this is the draft that filing refused, unchanged: ${proposal.filingRefusal.reason}` });
      }
      if (linted.repaired.length === 0) return { parsed: draft, violations: linted.violations };
      log("inbox.draft_autofixed", { proposal_id: proposal.id, attempt, repaired: linted.repaired, remaining: linted.violations.length });
      return { parsed: { ...draft, fragmentYaml: linted.fragmentYaml }, violations: linted.violations };
    };
    let lastWorker: DraftWorkerResult | undefined;
    let lastRequestedModel: string | null = null;
    try {
      // Project the loaded rows once per rung; each proposal keeps the landed tasks its own text names.
      const rows = planRows ??= projectPlanRows(currentPlanText);
      const planIndex = draftPlanIndexFromRows(proposal, rows, deps.indexMode, deps.topK);
      const planIndexChars = planIndex.text.length;
      const initialPrompt = inboxDraftPrompt(proposal, currentPlanText, runId, planIndex);
      // A redraft is a new session: its prompt is the proposal's own, re-indexed to the rows the failed drafts cite.
      const retryBase = (fragments: readonly string[]) => {
        if (deps.retryFullIndex) return { text: initialPrompt, indexChars: planIndexChars, index: "full" as const };
        const cited = citedDependsOnIndex(proposal, rows, fragments);
        return { text: inboxDraftPrompt(proposal, currentPlanText, runId, cited), indexChars: cited.text.length, index: "cited" as const };
      };
      const generation = snapshot?.generation;
      const saved = cashFit ? deps.cashResumes?.[proposal.id] : undefined;
      const resume = saved?.generation === generation ? saved : undefined;
      let dirty: DraftRelint | undefined;
      let prompt = initialPrompt;
      let promptTail = "";
      let promptIndex: ReturnType<typeof retryBase> | undefined;
      let parsed: ReturnType<typeof parseDraftedCandidate> = null;
      let violations: DraftLintViolation[] = [];
      // cc71f2 SELF-LINT: draft, lint, and on a blocking violation redraft with the failures in hand, bounded, so a
      // fired proposal reaches READY without an operator cleanup pass.
      // W1-T4864: a dirty relint walks the LADDER instead of re-rolling the same model.
      let avoidModels: string[] = [];
      let hasPaidCashWork = false;
      let attempts = 0;
      let unreadableCash: { outcome: DraftRungOutcome; deployment: string } | undefined;
      for (let attempt = 1; attempt <= MAX_DRAFT_LINT_ATTEMPTS; attempt++) {
        lastWorker = undefined;
        lastRequestedModel = null;
        const retry = attempt === 1 ? resume : undefined;
        const cashAttempt = retry?.attempt ?? attempt;
        const cashDirty = retry ? retry.relint : dirty;
        const cashFragment = retry && cashDirty ? relintPromptFragment(cashDirty.prompt) : undefined;
        const cashBase = retry && cashDirty ? retryBase(cashFragment === undefined ? [] : [cashFragment]) : undefined;
        const cashPrompt = cashBase && cashDirty ? `${cashBase.text}\n\n${cashDirty.prompt}` : prompt;
        const cashIndexChars = cashBase?.indexChars ?? promptIndex?.indexChars ?? planIndexChars;
        const cashAvoidModels = retry ? [...retry.avoidModels] : avoidModels;
        const paidDeployments = [...(retry?.paidDeployments ?? [])];
        const fallthrough = draftFallthrough();
        const logCashSkip = (skipped: Extract<CashDraftFit, { fits: false }>, expectedRequests: number, promptChars: number) => {
          log("inbox.draft_cash_skipped", { proposal_id: proposal.id, attempt: cashAttempt, reason: skipped.reason, deployment: skipped.deployment,
            estimated_tokens: skipped.estimatedTokens, window_tokens: skipped.reason === "window" ? skipped.windowTokens ?? null : null,
            estimated_usd: skipped.reason === "allowance" ? skipped.estimatedUsd : null,
            left_usd: skipped.reason === "allowance" ? skipped.leftUsd : null, expected_requests: expectedRequests,
            ...(skipped.reason === "allowance" && skipped.leftUsd === null ? { allowance_error: skipped.allowanceError } : {}),
            prompt_chars: promptChars, plan_index_chars: cashIndexChars });
        };
        let worker: DraftWorkerResult;
        let spawned: DraftWorkerResult | undefined;
        try {
          worker = spawned = await withGuardrailAttempt("relint-used", attempt, () =>
            deps.spawn(proposal, prompt, { attempt, avoidModels: [...avoidModels],
              onRequestedModel: model => { lastRequestedModel = model; },
              ...(cashFit ? { cashFit: input => {
                  const expectedRequests = expectedCashDraftRequests(requestHistory);
                  const fit = cashFit({ ...input, expectedRequests });
                  if (!fit.fits) logCashSkip(fit, expectedRequests, input.promptChars);
                  return fit;
                }, paidCashDeployments: paidDeployments,
                onCashFallback: (deployment, result, reason) => {
                  observeDraftFallback(fallthrough, result, deployment);
                  if (reason === "draft-contract") missDraftContract(accounts, proposal.id, result, deployment, draftContractMissShape(workerTranscript(result), result));
                  if (result.provider === "cash") observeCashDraftRequests(requestHistory, result);
                  if (draftHasPaidCashWork(result) && !paidDeployments.includes(deployment)) paidDeployments.push(deployment);
                } } : {}),
              ...(retry ? { cashRetry: { prompt: cashPrompt, avoidModels: cashAvoidModels } } : {}) }));
        } catch (error) {
          let skipped: Extract<CashDraftFit, { fits: false }>;
          if (error instanceof CashDraftSkippedError) skipped = error.fit;
          else if (cashFit && error instanceof OpenWeightRequestTooLargeError) {
            const expectedRequests = expectedCashDraftRequests(requestHistory);
            skipped = { fits: false, reason: "window", deployment: null,
              estimatedTokens: error.estimatedTokens * expectedRequests + OPENWEIGHT_MAX_COMPLETION_TOKENS };
            logCashSkip(skipped, expectedRequests, cashPrompt.length);
          } else throw error;
          const outcome: DraftRungOutcome = { proposalId: proposal.id, ok: false, error: `cash draft skipped before transport: ${skipped.reason}`,
            refused: { matched: `inbox.draft_cash_skipped:${skipped.reason}` }, cashDeferred: true,
            ...(generation && (retry || hasPaidCashWork || paidDeployments.length > 0)
              ? { cashResume: { generation, attempt: cashAttempt, paidDeployments, avoidModels: cashAvoidModels, relint: cashDirty } } : {}) };
          if (skipped.reason !== "allowance" || skipped.leftUsd !== null || !deps.escalate) return outcome;
          unreadableCash = { outcome, deployment: skipped.deployment };
          attempts = attempt;
          parsed = null;
          break;
        } finally {
          finalizeDraftAttempt(accounts, proposal.id, spawned && spawned.provider !== "cash" ? attempt : cashAttempt, fallthrough, spawned);
        }
        // W1-T14916: a withheld start (a retired daemon, an abandoned admission) never ran, so it keys no attempt.
        if (worker.notStarted) return { proposalId: proposal.id, ok: false, error: `draft worker not started: ${worker.notStarted}`,
          refused: { matched: `worker.not_started:${worker.notStarted}` } };
        if (retry && worker.provider === "cash") {
          attempt = cashAttempt;
          dirty = cashDirty;
          prompt = cashPrompt;
          promptTail = cashDirty ? `\n\n${cashDirty.prompt}` : "";
          promptIndex = cashBase;
          avoidModels = cashAvoidModels;
          hasPaidCashWork = true;
        }
        attempts = attempt;
        lastWorker = worker;
        hasPaidCashWork ||= draftHasPaidCashWork(worker) || paidDeployments.length > 0;
        if (cashFit && worker.provider === "cash") observeCashDraftRequests(requestHistory, worker);
        if (dirty) {
          // NAME THE FALL-THROUGH, with the model that actually answered — a spawn that ignored `avoidModels` shows up
          // here as from === to, which is the record a retried-same-model regression must leave.
          log("inbox.draft_fellthrough", {
            proposal_id: proposal.id,
            attempt,
            from: dirty.from,
            to: draftWorkerModel(worker),
            violations: dirty.violations,
          });
          dirty = undefined;
        }
        log("inbox.draft_synthesized", {
          proposal_id: proposal.id,
          draft_input_key: draftInputKey(proposal),
          attempt,
          session_id: worker.sessionId,
          cost_usd: worker.costUsd,
          subtype: worker.subtype,
          prompt_chars: worker.promptChars ?? prompt.length,
          plan_index_chars: promptIndex?.indexChars ?? planIndexChars,
          ...(promptIndex ? { retry_index: promptIndex.index } : {}),
          // A "full" retry repeats the first prompt, so it carries the shortlist whenever the first prompt did.
          ...(planIndex.shortlist && promptIndex?.index !== "cited" ? { plan_index_mode: "topk" } : {}),
          num_turns: worker.numTurns,
          ...workerLedgerFields(worker),
        });
        parsed = parseCounting(worker, draftWorkerModel(worker) ?? "unknown");
        if (!parsed && !worker.usageRefusal) {
          missDraftContract(accounts, proposal.id, worker, draftWorkerModel(worker) ?? "unknown", draftContractMissShape(workerTranscript(worker), worker));
        }
        if (!parsed) break; // no markers — nothing to lint or usefully retry (handled below)
        parsed = composeDraftStamp(proposal.id, parsed, deps.clock);
        ({ parsed, violations } = lintAndRepair(parsed, attempt));
        // Lint-clean, or repaired clean: cache it. W1-T18636: an empty list is an answer, so no redraft asks for invented work.
        if (violations.length === 0 || draftFilesNoTask(parsed)) break;
        if (attempt < MAX_DRAFT_LINT_ATTEMPTS) {
          log("inbox.draft_relint", { proposal_id: proposal.id, attempt, checks: violations.map((v) => v.check), violations: violations.map((v) => v.message) });
          const from = draftWorkerModel(worker);
          if (from !== null && !avoidModels.includes(from)) avoidModels.push(from);
          dirty = { from, violations: violations.map((v) => v.message),
            prompt: inboxDraftRelintPrompt(proposal, parsed.fragmentYaml, violations) };
          promptIndex = retryBase([parsed.fragmentYaml]);
          promptTail = `\n\n${dirty.prompt}`;
          prompt = `${promptIndex.text}${promptTail}`;
        }
      }
      if (deps.escalate && (unreadableCash || (lastWorker && !lastWorker.usageRefusal && (!parsed || (violations.length > 0 && !draftFilesNoTask(parsed)))))) {
        const reason = unreadableCash ? "allowance-unreadable" : parsed ? "dirty-lint" : "fragment-contract";
        // With no failed fragment there is nothing cited: the escalation keeps the prompt as it stands.
        const tailFragment = relintPromptFragment(promptTail);
        const escalationIndex = parsed ? retryBase([...(tailFragment === undefined ? [] : [tailFragment]), parsed.fragmentYaml]) : promptIndex;
        const escalationPrompt = parsed
          ? `${escalationIndex!.text}${promptTail}\n\n${inboxDraftRelintPrompt(proposal, parsed.fragmentYaml, violations)}`
          : `${prompt}\n\nThe cash draft missed the fragment contract. Re-emit the complete fragment and STAMP using the literal markers in the prompt.`;
        try {
          const escalate = deps.escalate;
          const escalated = await withGuardrailAttempt("relint-used", attempts + 1, () => escalate(proposal, escalationPrompt, reason));
          if (escalated) {
            log("inbox.draft_escalated", {
              proposal_id: proposal.id,
              from: unreadableCash?.deployment ?? (lastWorker ? draftWorkerModel(lastWorker) : null),
              to: escalated.servedModel ?? draftWorkerModel(escalated),
              reason,
              ...(reason === "dirty-lint" ? { checks: violations.map((v) => v.check) } : reason === "fragment-contract" && accounts.get(proposal.id)?.lastRan ? { checks: ["fragment-contract"] } : {}),
            });
            finalizeDraftAttempt(accounts, proposal.id, undefined, undefined, escalated);
            log("inbox.draft_synthesized", {
              proposal_id: proposal.id,
              draft_input_key: draftInputKey(proposal),
              attempt: attempts + 1,
              session_id: escalated.sessionId,
              cost_usd: escalated.costUsd,
              subtype: escalated.subtype,
              prompt_chars: escalated.promptChars ?? escalationPrompt.length,
              plan_index_chars: escalationIndex?.indexChars ?? planIndexChars,
              retry_index: escalationIndex?.index ?? "full",
              ...(planIndex.shortlist && escalationIndex?.index !== "cited" ? { plan_index_mode: "topk" } : {}),
              num_turns: escalated.numTurns,
              ...workerLedgerFields(escalated),
            });
            lastWorker = escalated;
            const candidate = parseCounting(escalated, escalated.servedModel ?? draftWorkerModel(escalated) ?? "unknown");
            if (candidate) ({ parsed, violations } = lintAndRepair(composeDraftStamp(proposal.id, candidate, deps.clock), attempts + 1));
            else if (!escalated.usageRefusal) missDraftContract(accounts, proposal.id, escalated, escalated.servedModel ?? draftWorkerModel(escalated) ?? "unknown",
              draftContractMissShape(workerTranscript(escalated), escalated));
          }
        } catch (error) {
          // A failed subscription attempt cannot discard the cash fragment already produced.
          log("inbox.draft_escalation_error", { proposal_id: proposal.id, error: String((error as Error)?.message ?? error) });
        }
      }
      if (unreadableCash && !lastWorker) return unreadableCash.outcome;
      if (!parsed) {
        // W1-T2564: A REFUSED RUN PRODUCES NO OUTPUT, SO IT LANDS HERE LOOKING MALFORMED. The bare error sent every
        // reader toward the prompt; `lastWorker.usageRefusal` re-labels it.
        const refusal = lastWorker?.usageRefusal;
        // W1-T3350: the four ways a parse can fail are FOUR reasons, not one string, and the
        // counts ride alongside so a rate spike has a shape a reader can act on.
        const failure = describeDraftParseFailure(lastWorker ? workerTranscript(lastWorker) : "");
        const error = refusal
          ? `refused by the account before any output: ${refusal.matched}`
          : (failure.reason ?? "no FRAGMENT/STAMP markers in worker output");
        log("inbox.draft_error", {
          proposal_id: proposal.id,
          ...draftModelFields(lastWorker),
          ...(lastWorker ? { provider: lastWorker.provider, model: draftWorkerModel(lastWorker), selection_assignment_id: lastWorker.selectionAssignmentId } : {}),
          error,
          fragments: failure.fragments,
          stamps: failure.stamps,
          output_chars: failure.outputChars,
          ...(refusal
            ? {
                usage_refused: true,
                ...(refusal.resetsAtMs === undefined ? {} : { usage_resets_at: new Date(refusal.resetsAtMs).toISOString() }),
              }
            : {}),
        });
        return {
          proposalId: proposal.id,
          ok: false,
          error,
          ...(refusal
            ? { refused: { matched: refusal.matched, ...(refusal.resetsAtMs === undefined ? {} : { resetsAtMs: refusal.resetsAtMs }) } }
            : {}),
        };
      }
      // W1-T18636: the readiness check can't tell this draft from a good one, so it is never cached: the try is spent and
      // the refused draft stays as it was, with its own wait.
      const unchanged = violations.find((v) => v.check === DRAFT_UNCHANGED);
      if (unchanged) {
        log("inbox.draft_error", { proposal_id: proposal.id, ...draftModelFields(lastWorker), error: unchanged.message });
        settleDraftAccount(accounts, proposal.id, violations.map((v) => v.check));
        return { proposalId: proposal.id, ok: false, error: unchanged.message };
      }
      const candidate: DraftedCandidate = {
        ...(snapshot ? { completion: { snapshot, lintClean: violations.length === 0, violations: violations.map(v => v.message), modelFields: draftModelFields(lastWorker) } } : {}),
        ...(parsed.releaseTaskId ? { releaseTaskId: parsed.releaseTaskId } : {}),
        proposalId: proposal.id,
        fragmentYaml: parsed.fragmentYaml,
        stampLine: parsed.stampLine,
        anchorFingerprint: anchorFingerprint(proposal.evidenceAnchors),
      };
      if (violations.length === 0 && !parsed.releaseTaskId) {
        // The evidence the operator flips inboxDraftIndex on: under "full", what a shortlist at this k would have
        // missed; under "topk", a dependency the drafter found by its own search.
        const k = deps.topK ?? DEFAULT_DEPENDS_ON_SHORTLIST_K;
        const recall = draftShortlistRecallFromRows(proposal, rows, parsed.fragmentYaml, k);
        if (recall) log("inbox.draft_shortlist_recall", { proposal_id: proposal.id, mode: deps.indexMode ?? "full", k, ...recall });
      }
      // A still-dirty draft after the bounded retries is cached anyway and surfaces NOT-READY, but the unresolved set
      // is named on the ledger so the retro sees what the rung could not fix.
      settleDraftAccount(accounts, proposal.id, violations.map((v) => v.check));
      if (!deps.causalScope) log("inbox.drafted", { proposal_id: proposal.id, draft_input_key: draftInputKey(proposal), ...draftModelFields(lastWorker), lint_clean: violations.length === 0, unresolved_violations: violations.map((v) => v.message) });
      return { proposalId: proposal.id, ok: true, candidate };
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      log("inbox.draft_error", { proposal_id: proposal.id, ...draftModelFields(lastWorker, lastRequestedModel), error });
      return { proposalId: proposal.id, ok: false, error,
        ...(e instanceof CashDraftResumeBlockedError ? { refused: { matched: e.message }, cashDeferred: true } : {}) };
    }
  };

  // W1-T2664: the volume cap was also an accidental wall-clock multiplier. A tiny indexed pool makes elapsed time
  // approach the slowest proposal, not their sum.
  // Why: the measured sequential drafts that crossed the sweep's await bound — docs/forensics/inbox.md.
  const outcomes = new Array<DraftRungOutcome>(toDraft.length);
  let nextIndex = 0;
  const runLane = async (): Promise<void> => {
    while (nextIndex < toDraft.length) {
      const index = nextIndex++;
      const { proposal, snapshot } = captured[index];
      const outcome = await draftOne(proposal, snapshot);
      const accountRow = draftAccountRow(accounts.get(proposal.id), proposal.id, draftInputKey(proposal), outcome);
      if (accountRow) deps.log("inbox.draft_account", accountRow);
      if (snapshot) {
        outcome.snapshot = snapshot;
      }
      outcomes[index] = outcome;
    }
  };
  const concurrency = Math.min(DAEMON_DRAFT_BATCH_CAP, toDraft.length);
  await Promise.all(Array.from({ length: concurrency }, () => runLane()));
  return outcomes;
}

// ── Real-world evidence-anchor adapter (git grep, never a network call) ──────────────────

/** REAL {@link ReadinessContext.grepAnchorTrue}. Git grep's exit codes decide: 0 is true, EXACTLY 1 is false, and
 *  anything else is a genuine error and is thrown, never folded into "not true". */
export function gitGrepAnchorTrue(cwd: string, ref: string, anchor: EvidenceAnchor): boolean {
  const args = anchor.path ? ["grep", "-I", "-q", "-e", anchor.pattern, ref, "--", anchor.path] : ["grep", "-I", "-q", "-e", anchor.pattern, ref];
  try {
    execFileSync("git", args, { cwd, stdio: "ignore" });
    return true;
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { status?: number | null };
    if (err.status === 1) return false;
    throw err;
  }
}

/** BACKSTOP: how long one evidence-anchor `git grep` may run off the loop before it is killed. A sync grep held the
 *  daemon loop up to 29 s (2026-10-06 loop_lag rows); this fires only on a grep already far past that. */
export const ANCHOR_GREP_TIMEOUT_MS = 120_000;

/** An evidence-anchor grep that ran past its bound and was killed: neither "true" nor "false". */
export class AnchorGrepTimeoutError extends RmdError {
  constructor(readonly anchor: EvidenceAnchor, readonly timeoutMs: number) {
    super("git", GENERIC_EXIT_CODE, `git grep for evidence anchor "${anchor.description}" exceeded its ${timeoutMs}ms bound and was killed`, {
      pattern: anchor.pattern,
      timeoutMs,
    });
    this.name = "AnchorGrepTimeoutError";
  }
}

/** One awaited program, injectable so a test can stand in a slow or failing child. */
export type AnchorGrepExecFile = typeof execFileRouted;

interface AnchorGrepWarmPass {
  anchors: readonly EvidenceAnchor[];
  batches: Map<AnchorGrepExecFile, Map<string, Promise<string>>>;
}

// W1-T6277: carry the whole pass through the existing single-anchor callback without changing its callers.
const anchorGrepWarmPass = new AsyncLocalStorage<AnchorGrepWarmPass>();

function batchableAnchor(anchor: EvidenceAnchor): boolean {
  // Regex dialects and locale-sensitive expressions stay with Git's matcher (W1-T6277).
  return /^[\x20-\x7e]*$/.test(anchor.pattern) && !/[\\.*+?^$()[\]{}|]/.test(anchor.pattern);
}

/** {@link gitGrepAnchorTrue} OFF THE EVENT LOOP, with the same exit-code contract: 0 is true, EXACTLY 1 is false, and
 *  anything else rejects with the child's own error. Past `timeoutMs` the child gets SIGTERM, then SIGKILL after a
 *  grace, and the call rejects with {@link AnchorGrepTimeoutError} — a named failure, never a guessed answer. */
export function gitGrepAnchorTrueAsync(
  cwd: string,
  ref: string,
  anchor: EvidenceAnchor,
  timeoutMs = ANCHOR_GREP_TIMEOUT_MS,
  run: AnchorGrepExecFile = execFileRouted,
): Promise<boolean> {
  const pass = anchorGrepWarmPass.getStore();
  const grouped = pass !== undefined && batchableAnchor(anchor);
  const groupKey = JSON.stringify([cwd, ref, anchor.path || null, timeoutMs]);
  let batches = pass?.batches.get(run);
  if (pass !== undefined && batches === undefined) pass.batches.set(run, batches = new Map());
  const pending = grouped ? batches?.get(groupKey) : undefined;
  const grep = (): Promise<string> => {
    const patterns = grouped
      ? [...new Set(pass.anchors.filter((a) => (a.path || null) === (anchor.path || null) && batchableAnchor(a)).map((a) => a.pattern))]
      : [anchor.pattern];
    const args = ["grep", "-I", ...(grouped ? ["--no-color", "--no-line-number", "--no-column", "--no-heading", "--no-break", "-h"] : ["-q"]), ...patterns.flatMap((pattern) => ["-e", pattern]), ref, ...(anchor.path ? ["--", anchor.path] : [])];
    return run("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, escalateAfterMs: GIT_FETCH_KILL_GRACE_MS }).then(
      ({ stdout }) => (grouped ? stdout : "matched"),
      (err: unknown) => {
        if (err instanceof LoopBoundedChildTimeout) throw new AnchorGrepTimeoutError(anchor, timeoutMs);
        // The error carries the exit code as `code` (a number); a spawn failure or a lost answer carries a string code.
        if ((err as { code?: unknown }).code === 1) return "";
        throw err;
      },
    );
  };
  const result = pending ?? grep();
  if (grouped && pending === undefined) batches!.set(groupKey, result);
  return result.then(
    // A batchable pattern holds no line break, so a match in the text is a match in one of its lines. Splitting the text
    // for each anchor held core's loop 72 s in 30 min (2026-12-26).
    (text) => grouped ? text !== "" && text.includes(anchor.pattern) : text === "matched",
    (err: unknown) => {
      if (err instanceof AnchorGrepTimeoutError) throw new AnchorGrepTimeoutError(anchor, timeoutMs);
      throw err;
    },
  );
}

/**
 * W1-T4261: cache {@link gitGrepAnchorTrue} by commit sha and anchor pattern/path; a new sha clears it,
 * an unresolved sha caches nothing. Per-proposal spawns cost 39% of serve CPU across 693 proposals
 * on 2026-09-23; a fixed tree makes these cached answers exact.
 */
export interface AnchorGrepCache {
  sha?: string;
  results: Map<string, boolean>;
  /** W1-T13302: the files changed between two commits, or undefined when that cannot be read. With it, a move to a
   *  new sha keeps every answer whose path scope holds no changed file; without it, a new sha empties the cache. */
  changedFiles?: AnchorChangedFiles;
}

/** The repo-relative files that differ between commits `from` and `to` (both names of a rename), or undefined. */
export type AnchorChangedFiles = (from: string, to: string) => readonly string[] | undefined;

/** W1-T13302: past this many changed files, a move empties the cache instead of carrying it.
 *  BACKSTOP: a normal main move changes a handful of files and is carried; only a bulk move trips this. */
export const ANCHOR_CARRY_MAX_CHANGED_FILES = 2_000;

/** How long the one `git diff --name-only` of a move may run before the move empties the cache instead.
 *  BACKSTOP: a healthy diff of two commits returns in well under a second; only a wedged git trips this. */
export const ANCHOR_CARRY_DIFF_TIMEOUT_MS = 10_000;

/** REAL {@link AnchorChangedFiles}: `git diff --name-only --no-renames -z from to` in `cwd`, through the hardened
 *  leaf (pinned gitdir, no ext-diff/textconv, no code-executing config). Any failure (a commit gone, a timeout, a
 *  refused pin or config) answers undefined, and the caller empties the cache as before. */
export function gitAnchorChangedFiles(cwd: string): AnchorChangedFiles {
  return (from, to) => {
    try {
      const out = hostWorktreeGit(cwd, ["diff", "--name-only", "--no-renames", "-z", from, to, "--"],
        { timeout: ANCHOR_CARRY_DIFF_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
      return out.split("\0").filter((name) => name !== "");
    } catch (_err) {
      // Carried, not erased: an unreadable diff means "do not carry", and the cache empties as it did before W1-T13302.
      return undefined;
    }
  };
}

/** True when a grep of `path` at the new commit could answer differently: a changed file lies in its scope. A
 *  path-less anchor, or a pathspec with glob or magic characters, is in scope of every change. */
function anchorScopeChanged(path: string | null, changed: ReadonlySet<string>, changedList: readonly string[]): boolean {
  if (changedList.length === 0) return false;
  if (path === null || path === "" || path === "." || /[*?[\]\\]/.test(path) || path.startsWith(":")) return true;
  const scope = path.replace(/^\.\//, "").replace(/\/+$/, "");
  if (changed.has(scope)) return true;
  const prefix = `${scope}/`;
  return changedList.some((name) => name.startsWith(prefix));
}

/** BACKSTOP, not the control: a new main sha is what normally empties {@link AnchorGrepCache}. This only stops one
 *  sha's map outgrowing any registry this repo has held (693 proposals, one or two anchors each, on 2026-09-23). */
export const ANCHOR_GREP_CACHE_MAX_ENTRIES = 20_000;

export function createAnchorGrepCache(changedFiles?: AnchorChangedFiles): AnchorGrepCache {
  return changedFiles === undefined ? { results: new Map() } : { results: new Map(), changedFiles };
}

/** Look `anchor` up in `cache` for commit `sha`, running `grep` (against that sha) only on a miss. A throwing grep is
 *  never cached — the error propagates exactly as the uncached call's would. */
export function cachedAnchorGrep(
  cache: AnchorGrepCache,
  sha: string | undefined,
  anchor: EvidenceAnchor,
  grep: (ref: string, anchor: EvidenceAnchor) => boolean,
): boolean {
  if (sha === undefined) return grep("origin/main", anchor);
  resetAnchorGrepCacheFor(cache, sha);
  const key = anchorGrepKey(anchor);
  const hit = cache.results.get(key);
  if (hit !== undefined) return hit;
  const answer = grep(sha, anchor);
  cache.results.set(key, answer);
  return answer;
}

/** The cache key of one anchor: its pattern and path, the only inputs a grep at a fixed sha reads. */
function anchorGrepKey(anchor: EvidenceAnchor): string {
  return JSON.stringify([anchor.pattern, anchor.path ?? null]);
}

/** A new sha empties the cache, unless W1-T13302's carry can keep the answers no changed file can affect; the
 *  {@link ANCHOR_GREP_CACHE_MAX_ENTRIES} backstop always empties it. */
function resetAnchorGrepCacheFor(cache: AnchorGrepCache, sha: string): void {
  if (cache.sha === sha && cache.results.size < ANCHOR_GREP_CACHE_MAX_ENTRIES) return;
  const from = cache.sha;
  cache.sha = sha;
  if (from === undefined || from === sha || cache.changedFiles === undefined || cache.results.size === 0) {
    cache.results.clear();
    return;
  }
  const changed = cache.changedFiles(from, sha);
  if (changed === undefined || changed.length > ANCHOR_CARRY_MAX_CHANGED_FILES) {
    cache.results.clear();
    return;
  }
  // INVARIANT carried-equals-fresh: a grep of a path whose files did not change answers what it answered at `from`.
  const changedSet = new Set(changed);
  for (const key of [...cache.results.keys()]) {
    const [, path] = JSON.parse(key) as [string, string | null];
    if (anchorScopeChanged(path, changedSet, changed)) cache.results.delete(key);
  }
}

/** How many anchor greps one warm pass keeps in flight at once. */
export const ANCHOR_GREP_WARM_CONCURRENCY = 4;

/**
 * Fill `cache` for `sha` with every anchor's answer BEFORE the sync readiness pass reads it, each miss through the
 * async `grep`, so the daemon loop never waits on a `git grep` child (2026-10-06: up to 29 s a spawn). A failed or
 * timed-out grep is NOT cached, as {@link cachedAnchorGrep} never caches a throw; it is returned by key so
 * {@link warmedAnchorGrep} rethrows it where the sync grep would have thrown, and the next pass retries it.
 */
export async function warmAnchorGrepCache(
  cache: AnchorGrepCache,
  sha: string | undefined,
  anchors: readonly EvidenceAnchor[],
  grep: (ref: string, anchor: EvidenceAnchor) => Promise<boolean>,
  concurrency = ANCHOR_GREP_WARM_CONCURRENCY,
): Promise<Map<string, unknown>> {
  const failures = new Map<string, unknown>();
  if (sha === undefined) return failures;
  resetAnchorGrepCacheFor(cache, sha);
  const misses = new Map<string, EvidenceAnchor>();
  for (const anchor of anchors) {
    const key = anchorGrepKey(anchor);
    if (!cache.results.has(key)) misses.set(key, anchor);
  }
  const queue = [...misses.entries()];
  const lane = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const [key, anchor] = next;
      try {
        const answer = await grep(sha, anchor);
        // The backstop bound still holds: past it, the rest stay misses and take the sync path.
        if (cache.sha === sha && cache.results.size < ANCHOR_GREP_CACHE_MAX_ENTRIES) cache.results.set(key, answer);
      } catch (err) {
        // Carried, not erased: warmedAnchorGrep rethrows this exact error for this key.
        failures.set(key, err);
      }
    }
  };
  await anchorGrepWarmPass.run({ anchors: [...misses.values()], batches: new Map() },
    () => Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => lane())));
  return failures;
}

/** The readiness pass's grep after {@link warmAnchorGrepCache}: a key whose warm grep failed rethrows THAT error
 *  (the sync grep would have thrown there too); every other key answers through {@link cachedAnchorGrep}. */
export function warmedAnchorGrep(
  cache: AnchorGrepCache,
  sha: string | undefined,
  failures: ReadonlyMap<string, unknown>,
  anchor: EvidenceAnchor,
  grep: (ref: string, anchor: EvidenceAnchor) => boolean,
): boolean {
  const key = anchorGrepKey(anchor);
  if (failures.has(key)) throw failures.get(key);
  return cachedAnchorGrep(cache, sha, anchor, grep);
}

/** A file's text, or undefined when it cannot be read — every caller below treats absent and unreadable alike. */
export type ReadGitFile = (path: string) => string | undefined;

function readGitFileOrUndefined(path: string): string | undefined {
  try {
    return fs.readFileSync(path, "utf8");
  } catch (_err) {
    // Absent, a directory, or unreadable all mean "this layout does not carry the ref here"; the resolver
    // below tries the next place and finally answers undefined, which caches nothing.
    return undefined;
  }
}

/**
 * W1-T4261 — `origin/main`'s sha read straight from the repo's ref files, never a subprocess: `.git` (a directory,
 * or a worktree's `gitdir:` file), its `commondir`, then the loose ref and `packed-refs`. MEASURED: `git rev-parse`
 * costs ~5 ms a spawn; these reads cost microseconds, so the memo can check the commit on every pass. Undefined for
 * any layout this does not recognise (a symbolic ref, a reftable store) — the caller then caches nothing.
 */
export function readOriginMainSha(root: string, readText: ReadGitFile = readGitFileOrUndefined): string | undefined {
  const dotGit = join(root, ".git");
  const pointer = readText(dotGit);
  const gitDir = pointer?.startsWith("gitdir:") ? resolvePath(root, pointer.slice("gitdir:".length).trim()) : dotGit;
  const common = readText(join(gitDir, "commondir"));
  const commonDir = common === undefined ? gitDir : resolvePath(gitDir, common.trim());
  const loose = readText(join(commonDir, "refs", "remotes", "origin", "main"))?.trim();
  if (loose !== undefined && /^[0-9a-f]{40,64}$/.test(loose)) return loose;
  const packed = readText(join(commonDir, "packed-refs"));
  return packed === undefined ? undefined : /^([0-9a-f]{40,64}) refs\/remotes\/origin\/main$/m.exec(packed)?.[1];
}

// ── Rendering (design (c): the reasoning rides with the recommendation) ──────────────────

/** Human-readable inbox listing — READY items carry their drafted tasks, every non-ready item names its failing
 *  predicates, and a deferred item is never presented as a recommendation. */
export function renderInbox(classifications: InboxClassification[]): string {
  if (classifications.length === 0) return "rmd inbox: no active proposals.";
  const lines: string[] = [];
  const ready = classifications.filter((c) => c.state === "ready");
  const deferred = classifications.filter((c) => c.state === "deferred_with_trigger");
  const notReady = classifications.filter((c) => c.state === "not_ready");
  const ratified = classifications.filter((c) => c.state === "ratified");
  const drafting = classifications.filter((c) => c.state === "drafting");
  const retired = classifications.filter((c) => c.state === "retired");
  const declined = classifications.filter((c) => c.state === "declined");

  lines.push(
    `rmd inbox: ${ready.length} READY, ${notReady.length} not ready, ${deferred.length} deferred-with-trigger, ` +
      `${drafting.length} drafting, ${ratified.length} already ratified, ${retired.length} retired, ` +
      `${declined.length} declined.`,
  );
  for (const c of ready) {
    lines.push("");
    lines.push(`READY — ${c.proposalId}`);
    // W1-T2461: a READY row with no cached draft used to print two blank fields, which read as a rendering failure.
    // Readiness is untouched — still computed, never read off the draft cache.
    if (c.draft) {
      lines.push(`  stamp: ${c.draft.stampLine}`);
      lines.push(`  drafted tasks:\n${c.draft.fragmentYaml.replace(/^/gm, "    ")}`);
    } else if (c.releaseTaskId) {
      lines.push(`  release: ${c.releaseTaskId} (existing parked shard)`);
    } else {
      lines.push(`  draft: not cached`);
    }
    // W1-T13861: a skill draft's held-out eval state, the line the panel's ready item carries too.
    if (c.skillFile) lines.push(`  ${skillEvalInboxStatus(c.skillFile.markdown, c.skillEval, c.skillEvalAuto)}`);
  }
  // W1-T193: a proposal currently mid-draft is named, with its spawn time — the same
  // never-render-nothing-during-a-legitimate-window bar the console's card carries.
  for (const c of drafting) {
    lines.push("");
    lines.push(`DRAFTING — ${c.proposalId} (spawned ${c.draftSpawnedAt ?? "unknown time"})`);
  }
  for (const c of notReady) {
    lines.push("");
    lines.push(`NOT READY — ${c.proposalId}`);
    for (const r of c.reasons) lines.push(`  [${r.predicate}] ${r.detail}`);
  }
  for (const c of deferred) {
    lines.push("");
    lines.push(`DEFERRED-WITH-TRIGGER — ${c.proposalId} (never recommended)`);
    lines.push(`  trigger: ${c.trigger?.description ?? ""} (fired=${String(c.trigger?.fired ?? false)})`);
  }
  // W1-T190: a ratified proposal is NEVER listed under READY, since offering an affordance `rmd approve` would refuse
  // is the wrong-affordance shape W1-T182 removes elsewhere.
  for (const c of ratified) {
    lines.push("");
    lines.push(`RATIFIED — ${c.proposalId} (already ratified via a prior \`rmd approve\`; no longer active)`);
  }
  // W1-T2451: a proposal whose referent resolved is named here, not silently dropped — retirement is a state, and
  // this is where an operator sees the finding existed and why it went moot.
  for (const c of retired) {
    lines.push("");
    lines.push(`RETIRED — ${c.proposalId} (${c.retiredReason ?? "referent resolved"})`);
  }
  // W1-T2604: a declined proposal is named here too, mirroring RETIRED above — the two "state, never delete"
  // families, each with its own reason field and its own trigger.
  for (const c of declined) {
    lines.push("");
    lines.push(`DECLINED — ${c.proposalId} (${c.declinedReason ?? "declined by an operator"})`);
  }
  return lines.join("\n");
}

// ── The digest's ready-count block (W1-T112: the morning pulse) ──────────────────────────
//
// Latest-wins snapshot discipline, like ops.ts's AlertsPollSummary: digest.ts reads the LATEST `inbox.polled` line in
// its window, a snapshot rather than an additive event count. Rendered SOFT, so this module can land or not without
// the digest depending on it.

export interface InboxPollSummary {
  /** How many active proposals classified READY this poll — the digest's "N ready" count. */
  ready: number;
}

/** Reduce a batch of classifications to the digest's ready count. Pure. */
export function summarizeInboxPoll(classifications: InboxClassification[]): InboxPollSummary {
  return { ready: classifications.filter((c) => c.state === "ready").length };
}

/** One-line render of an {@link InboxPollSummary} — what the digest prints ("inbox: <this>"). */
export function renderInboxPollSummary(s: InboxPollSummary): string {
  return `${s.ready} ready`;
}

// ── State-side registry shapes; W1-T240's one write-side helper for them is below ─────────────────

/** `<config.root>/state/inbox-proposals.json` — the ACTIVE-proposal registry. */
export interface ProposalRegistry {
  proposals: Proposal[];
}

/** `<config.root>/state/inbox-drafts.json` — the draft cache, keyed by proposal id. */
export interface DraftCache {
  [proposalId: string]: DraftedCandidate;
}

/** W1-T1270: the discriminated outcome {@link parseProposalRegistryResult} reports, keeping apart the classes {@link
 *  parseProposalRegistry} collapses to `[]`. `"absent"` is the normal pre-population state; `"fault"` is a parse
 *  throw or a bad `proposals` key; `"ok"` may legitimately carry `[]`, which is never a fault. */
export type ProposalRegistryParseResult =
  | { kind: "absent" }
  | { kind: "fault"; reason: "malformed" | "wrong-shape" }
  | { kind: "ok"; proposals: Proposal[] };

/** Discriminated parse of a {@link ProposalRegistry} blob — see {@link ProposalRegistryParseResult} for what each
 *  outcome means. Never throws. {@link parseProposalRegistry} is the fail-soft-to-`[]` projection of this. */
export function parseProposalRegistryResult(text: string | undefined): ProposalRegistryParseResult {
  if (!text) return { kind: "absent" };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: "fault", reason: "malformed" };
  }
  const r = raw as { proposals?: unknown };
  if (typeof r !== "object" || r === null || !Array.isArray(r.proposals)) {
    return { kind: "fault", reason: "wrong-shape" };
  }
  return { kind: "ok", proposals: r.proposals as Proposal[] };
}

/** Parse a {@link ProposalRegistry} blob; `[]`, never a throw, on missing or malformed input. A caller needing to
 *  know WHY it came back empty calls {@link parseProposalRegistryResult}. */
export function parseProposalRegistry(text: string | undefined): Proposal[] {
  const result = parseProposalRegistryResult(text);
  return result.kind === "ok" ? result.proposals : [];
}

// ── W1-T2490: PROPOSAL SHARDING — one record per file, as `plan/tasks.d/` gave tasks ──────
//
// The registry was the last plan artifact still a single blob, so two minters filing in the same window contended on
// one file. {@link loadProposalRegistry} now merges the legacy blob with a sibling `inbox-proposals.d/` exactly as
// plan.ts's `loadPlan` merges `tasks.yaml` with `tasks.d/`, duplicate-id refusal included. Only a NEW or
// actively-rewritten proposal lands in a shard.

/** Sibling shard directory to `registryPath` — derived from the registry's own path, never hardcoded. */
export function proposalShardDir(registryPath: string): string {
  const stem = basename(registryPath, extname(registryPath));
  return join(dirname(registryPath), `${stem}.d`);
}

/** The shard file a proposal `id` is written to — DERIVED: a slug prefix plus a content hash, so two ids that slugify
 *  alike cannot collide. Reading keys on each shard's OWN `id`, never this name. */
function proposalShardFilename(id: string): string {
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 12);
  const slug = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${slug || "proposal"}-${hash}.json`;
}

function proposalShardPath(registryPath: string, id: string): string {
  return join(proposalShardDir(registryPath), proposalShardFilename(id));
}

/** Durability acknowledgement for a source-bound saved conversation, using the native blob and optional shard. */
export function syncProposalRegistryEntry(registryPath: string, proposalId: string): void {
  const sync = (path: string, directory = false): void => {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (directory ? fs.constants.O_DIRECTORY : 0));
    try {
      const stat = fs.fstatSync(fd);
      if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error("proposal durability requires a regular native store");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  };
  sync(registryPath);
  const shardPath = proposalShardPath(registryPath, proposalId);
  try { sync(shardPath); sync(proposalShardDir(registryPath), true); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } // A legacy blob entry need not have a shard.
  sync(dirname(registryPath), true);
}

/** List the shard files under `shardDir`. `[]` when it does not exist, the unmigrated case; any OTHER read failure is
 *  NOT forgiven, since an empty answer would hide every proposal it holds. */
function listProposalShardFiles(shardDir: string): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(shardDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw new Error(`cannot read proposal shard directory (${shardDir}): ${String(err)}`);
  }
  return entries.filter((f) => f.endsWith(".json")).sort();
}

const proposalShardTexts = new Map<string, Map<string, { key: string; text: string }>>();

/** Every shard, read synchronously (CLI callers); a shard whose inode, size and mtime held reuses its last text. */
function readProposalShards(shardDir: string): Map<string, ProposalShardEntry> {
  const prior = proposalShardTexts.get(shardDir);
  const seen = new Map<string, { key: string; text: string }>();
  const entries = listProposalShardFiles(shardDir).map((file) => {
    const shardPath = join(shardDir, file);
    let held: { key: string; text: string };
    try {
      const fd = fs.openSync(shardPath, "r");
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        const key = `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
        const cached = prior?.get(shardPath);
        held = cached?.key === key ? cached : { key, text: fs.readFileSync(fd, "utf8") };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      throw new Error(`cannot read proposal shard (${shardPath}): ${String(err)}`);
    }
    seen.set(shardPath, held);
    return parseProposalShard(shardPath, held.text);
  });
  proposalShardTexts.set(shardDir, seen);
  return indexProposalShards(entries);
}

/** One parsed shard; `text` lets a registry write skip an unchanged shard (W1-T9443). */
export interface ProposalShardEntry {
  proposal: Proposal;
  path: string;
  text: string;
}

function parseProposalShard(shardPath: string, text: string): ProposalShardEntry {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot read proposal shard (${shardPath}): ${String(err)}`);
  }
  const proposal = raw as Proposal;
  if (typeof proposal?.id !== "string" || proposal.id.length === 0) {
    throw new Error(`proposal shard (${shardPath}) has no valid 'id' field`);
  }
  return { proposal, path: shardPath, text };
}

/** Key shards by each file's OWN `id`; two files with one id are refused, as plan.ts refuses duplicate task ids. */
function indexProposalShards(entries: readonly ProposalShardEntry[]): Map<string, ProposalShardEntry> {
  const out = new Map<string, ProposalShardEntry>();
  for (const entry of entries) {
    const existing = out.get(entry.proposal.id);
    if (existing) {
      throw new Error(`duplicate proposal id '${entry.proposal.id}' (shard ${entry.path} collides with ${existing.path})`);
    }
    out.set(entry.proposal.id, entry);
  }
  return out;
}

export interface ProposalShardReaderFs {
  readdir(dir: string): Promise<string[]>;
  stat(path: string): Promise<{ ino: bigint; size: bigint; mtimeNs: bigint }>;
  readFile(path: string): Promise<string>;
}

const realProposalShardReaderFs: ProposalShardReaderFs = {
  readdir: (dir) => fs.promises.readdir(dir),
  stat: async (path) => {
    const s = await fs.promises.stat(path, { bigint: true });
    return { ino: s.ino, size: s.size, mtimeNs: s.mtimeNs };
  },
  readFile: (path) => fs.promises.readFile(path, "utf8"),
};

export interface ProposalShardRefreshCounts {
  files: number;
  read: number;
  unchanged: number;
  removed: number;
  ms: number;
}

export interface ProposalShardReader {
  refresh(): Promise<Map<string, ProposalShardEntry>>;
}

const isEnoent = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === "ENOENT";

/**
 * W1-T9443: {@link readProposalShards}' population and refusals, held for a daemon's life: `refresh()` re-reads only a file whose
 * (inode, size, mtime ns) moved. Writers land shards by rename, so a rewrite always moves the inode. A file unlinked
 * mid-refresh is gone; a refused refresh keeps the last good memo.
 */
export function createProposalShardReader(
  shardDir: string,
  io: { fs?: ProposalShardReaderFs; log?: (step: string, extra?: Record<string, unknown>) => void; clock?: Clock } = {},
): ProposalShardReader {
  const seam = io.fs ?? realProposalShardReaderFs;
  const clock = io.clock ?? systemClock;
  let memo = new Map<string, { digest: string; entry: ProposalShardEntry }>();
  const width = Math.max(1, Number(process.env.UV_THREADPOOL_SIZE) || 4);
  return {
    async refresh() {
      const started = clock.now();
      let names: string[];
      try {
        names = (await seam.readdir(shardDir)).filter((f) => f.endsWith(".json")).sort();
      } catch (err) {
        if (!isEnoent(err)) throw new Error(`cannot read proposal shard directory (${shardDir}): ${String(err)}`);
        names = [];
      }
      const next = new Map<string, { digest: string; entry: ProposalShardEntry }>();
      const results: Array<{ digest: string; entry: ProposalShardEntry } | undefined> = new Array(names.length);
      let read = 0;
      let cursor = 0;
      let failed = false;
      const work = async (): Promise<void> => {
        while (!failed && cursor < names.length) {
          const i = cursor++;
          const shardPath = join(shardDir, names[i]!);
          try {
            const s = await seam.stat(shardPath);
            const digest = `${s.ino}:${s.size}:${s.mtimeNs}`;
            const prior = memo.get(shardPath);
            if (prior && prior.digest === digest) {
              results[i] = prior;
              continue;
            }
            let text: string;
            try {
              text = await seam.readFile(shardPath);
            } catch (err) {
              if (isEnoent(err)) throw err;
              throw new Error(`cannot read proposal shard (${shardPath}): ${String(err)}`);
            }
            read++;
            results[i] = { digest, entry: parseProposalShard(shardPath, text) };
          } catch (err) {
            if (!isEnoent(err)) {
              failed = true;
              throw err;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(width, names.length) }, work));
      for (const r of results) if (r) next.set(r.entry.path, r);
      const population = indexProposalShards([...next.values()].map((r) => r.entry));
      const removed = [...memo.keys()].filter((path) => !next.has(path)).length;
      memo = next;
      const counts: ProposalShardRefreshCounts = { files: next.size, read, unchanged: next.size - read, removed, ms: clock.now() - started };
      io.log?.("proposal_shards.refreshed", { ...counts });
      return population;
    },
  };
}

/** Load `registryPath` merged with the sibling `inbox-proposals.d/` shards as ONE population, with the same signature
 *  every current reader's idiom already has. An id in BOTH resolves to the shard's copy, ONCE; an id claimed by TWO
 *  shard files is the collision {@link readProposalShards} refuses. */
export function loadProposalRegistry(registryPath: string): Proposal[] {
  const blobProposals = parseProposalRegistry(fs.existsSync(registryPath) ? fs.readFileSync(registryPath, "utf8") : undefined);
  const shards = readProposalShards(proposalShardDir(registryPath));
  const byId = new Map<string, Proposal>();
  for (const p of blobProposals) byId.set(p.id, p);
  for (const { proposal } of shards.values()) byId.set(proposal.id, proposal);
  return [...byId.values()];
}

// ── W1-T240: the ONE registry-write helper every writer of inbox-proposals.json goes through ──
//
// FOUR unsynchronised read-modify-write round trips used to exist, and the multi-writer path is genuine: `rmd serve`
// is a long-lived daemon, so any concurrent CLI invocation overlaps it. Two failure modes result — a TORN FILE, which
// {@link parseProposalRegistry}'s fail-soft "malformed -> []" turns into a SILENT empty registry rather than a
// visible error; and a LOST UPDATE, where whichever updater writes last wins.

export interface UpdateProposalRegistryOpts {
  /** Bounded synchronous compatibility wait (default 2000ms), not evidence that a holder is dead. */
  maxWaitMs?: number;
  signal?: AbortSignal;
  log?: (step: string, detail: Record<string, unknown>) => void;
  /** Poll interval while a live holder is waited out (ms). Default 20. */
  pollIntervalMs?: number;
  /** Injectable liveness probe (tests). Defaults to {@link defaultIsPidAlive}. */
  isPidAlive?: (pid: number) => boolean;
  /** Injectable blocking sleep (tests fake it to skip real delay). Default = a real, busy-wait-free sleep (mirrors
   *  lib/deployer.ts's own injected-sleep discipline). */
  sleep?: (ms: number) => void;
  /** Injectable process-start-time probe, forwarded to {@link isHolderStale} (tests).
   *  Defaults to a process-free /proc read; unavailable identity remains indeterminate. */
  getProcessStartTime?: (pid: number) => number | null;
  /** Called whenever a reclaim attempt loses the race to another reclaimer (see {@link reclaimStaleLock}). Defaults
   *  to a `console.error` trace; tests override it to observe the event directly instead of scraping stderr. */
  onLostReclaim?: (detail: { lockPath: string; reason: string }) => void;
  /** TEST-ONLY seam forwarded to {@link reclaimStaleLock}'s `beforeDelete`, so a test can prove the delete-time
   *  identity check refuses to clear a lock that is no longer the one it judged stale. */
  __beforeReclaimDelete?: () => void;
}

interface RegistryLockInfo {
  pid: number;
  host?: string;
  startedAt?: string;
}

/** Parse raw lock contents into a holder record, or `null` for garbage — the `parseHolder` contract. Takes bytes, not
 *  a path: {@link reclaimStaleLock} reads the lock through ONE descriptor. */
function parseRegistryLockInfo(raw: string): RegistryLockInfo | null {
  try {
    const o = JSON.parse(raw);
    return typeof o?.pid === "number" ? (o as RegistryLockInfo) : null;
  } catch {
    return null; // missing, unreadable, or garbage → no valid holder
  }
}

/** W1-T11128: the poll waits on a SharedArrayBuffer, never a forked `sleep` child — a fork per 20 ms poll is what
 *  stalled serve's main thread on a host already forking ~190 processes a second. Same bound, same interval. */
function defaultRegistryLockSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

/** Read the portable identity probe off the loop, retaining its existing parsing and unknown result. */
async function registryProcessStartTimeAsync(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8" }, (error, stdout) => {
      resolve(error ? null : defaultGetProcessStartTime(pid, {
        execFileSync: (() => stdout) as unknown as typeof execFileSync,
      }));
    });
  });
}

const ownedAsyncRegistryLocks = new Set<string>();

/** A deadline keeps the words every earlier waiter threw, so an existing caller's diagnostic still reads. */
function registryBusyMessage(outcome: string, lockPath: string, holder: RegistryLockInfo | undefined, budgetMs?: number): string {
  const heldBy = `(held by pid ${holder?.pid ?? "unknown"})`;
  return outcome === "deadline" && budgetMs !== undefined
    ? `proposal registry deadline: timed out after ${budgetMs}ms waiting for ${lockPath} ${heldBy}`
    : `proposal registry ${outcome}: ${lockPath} ${heldBy}`;
}

export class ProposalRegistryBusyError extends RmdError {
  constructor(readonly outcome: "same-process-busy" | "cancelled" | "deadline", readonly lockPath: string,
    readonly holder: RegistryLockInfo | undefined, budgetMs?: number) {
    super("registry", GENERIC_EXIT_CODE, registryBusyMessage(outcome, lockPath, holder, budgetMs),
      { outcome, lockPath, holder: holder ?? null });
    this.name = "ProposalRegistryBusyError";
  }
}

function registryWaitRefusal(opts: UpdateProposalRegistryOpts, outcome: ProposalRegistryBusyError["outcome"],
  lockPath: string, holder?: RegistryLockInfo, budgetMs?: number): never {
  opts.log?.("proposal_registry.lock_wait_refused", { outcome, lock_path: lockPath, holder: holder ?? null });
  throw new ProposalRegistryBusyError(outcome, lockPath, holder, budgetMs);
}

/** Whether `lockPath` still names the lock this process created: the identity and the bytes come from ONE
 *  descriptor, so they cannot describe two different files (CodeQL js/file-system-race). No symlink is followed. */
function registryLockStillOurs(lockPath: string, ours: { dev: number; ino: number }, bytesMatch: (raw: string) => boolean): boolean {
  const fd = fs.openSync(lockPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const current = fs.fstatSync(fd);
    return current.dev === ours.dev && current.ino === ours.ino && bytesMatch(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function recordRegistryHold(registryPath: string, started: number, opts: UpdateProposalRegistryOpts): void {
  try {
    // One bounded observation, not a liveness oracle or a history store. Never used to reclaim a lock.
    writeAtomic(`${registryPath}.lock-hold.json`, JSON.stringify({ held_ms: systemClock.now() - started }));
  } catch (error) {
    opts.log?.("proposal_registry.lock_measurement_unavailable", { reason: String(error) });
  }
}

/** Read-modify-write `registryPath`, guarded against the hazards this section's header describes. `update` sees the
 *  CURRENT proposals, re-read under the lock; returning `null` skips the write. */
export function updateProposalRegistry(
  registryPath: string,
  update: (current: Proposal[]) => Proposal[] | null,
  opts: UpdateProposalRegistryOpts = {},
): Proposal[] | null {
  const lockPath = `${registryPath}.lock`;
  const maxWaitMs = opts.maxWaitMs ?? 2000;
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0) throw new Error("synchronous proposal registry wait must be finite");
  const pollIntervalMs = opts.pollIntervalMs ?? 20;
  const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const sleep = opts.sleep ?? defaultRegistryLockSleep;
  fs.mkdirSync(dirname(lockPath), { recursive: true });

  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    try {
      // O_EXCL: create-or-fail, no TOCTOU gap — same discipline as acquireDrainLock / acquireInflightLock
      // (lib/drain-lock.ts, lib/inflight-lock.ts).
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // R-4: staleness is judged by isHolderStale — host, pid liveness and start-time reuse — NEVER by pid liveness
      // alone, and the reclaim's delete is conditioned on the lock's on-disk identity.
      const result = reclaimStaleLock(lockPath, {
        parseHolder: parseRegistryLockInfo,
        isStale: (held) => isHolderStale(held, { isPidAlive: isAlive, getProcessStartTime: opts.getProcessStartTime }),
        onLostReclaim: opts.onLostReclaim,
        beforeDelete: opts.__beforeReclaimDelete,
      });
      if (result.outcome === "live") {
        // Only locally owned async acquisitions are known to need this event loop to release.
        // A lock merely naming our pid (including another thread) retains the bounded compatibility wait.
        if (result.holder.pid === process.pid && ownedAsyncRegistryLocks.has(resolvePath(lockPath))) {
          registryWaitRefusal(opts, "same-process-busy", lockPath, result.holder);
        }
        if (Date.now() >= deadline) {
          throw new Error(`updateProposalRegistry: timed out after ${maxWaitMs}ms waiting for ${lockPath} (held by pid ${result.holder.pid})`);
        }
        sleep(pollIntervalMs);
        continue;
      }
      // "missing" | "reclaimed" | "lost" → loop back and retry the atomic create.
    }
  }

  // No hold is recorded here: only an async holder spans awaited reads, and the default synchronous writers keep
  // their exact on-disk footprint (the registry and its shard directory, nothing else).
  try {
    return updateLockedProposalRegistry(registryPath, update);
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
  }
}

/** Shared by both acquisition paths: one parser, shard population and atomic writer, always under the same lock. */
function updateLockedProposalRegistry(registryPath: string, update: (current: Proposal[]) => Proposal[] | null): Proposal[] | null {
    // W1-T2490: `current` is the SHARD-MERGED population, read under this SAME lock. `shards` is kept so the write
    // half below knows, per id, whether it already lives in its own file.
    const shardDir = proposalShardDir(registryPath);
    const shards = readProposalShards(shardDir);
    const blobProposals = parseProposalRegistry(fs.existsSync(registryPath) ? fs.readFileSync(registryPath, "utf8") : undefined);
    const byId = new Map<string, Proposal>();
    for (const p of blobProposals) byId.set(p.id, p);
    for (const { proposal } of shards.values()) byId.set(proposal.id, proposal);
    const current = [...byId.values()];

    const next = update(current);
    if (next === null) return null;
    for (const p of next) {
      const prior = current.find(before => before.id === p.id)?.automaticRetirement;
      if (p.automaticRetirement && JSON.stringify(p.automaticRetirement) !== JSON.stringify(prior) &&
        (!isMechanicalProducerObject(p) || !mechanicalAskPurpose(p)))
        throw new Error(`mechanical retirement purpose requires the maintained proof-audit producer (proposal ${p.id})`);
      const oldVerification = current.find(before => before.id === p.id)?.verificationAsk;
      if (p.verificationAsk && JSON.stringify(p.verificationAsk) !== JSON.stringify(oldVerification) && !isVerificationProducerObject(p))
        throw new Error("verification ask purpose requires the maintained verification producer");
    }
    const currentIds = new Set(current.map((p) => p.id));
    const nextIds = new Set(next.map((p) => p.id));

    // A shard mirror ABSENT from `next` was just dispositioned, so its file goes: the directory must never claim a
    // dispositioned record, and no later read may resurrect it.
    for (const { proposal, path: shardPath } of shards.values()) {
      if (!nextIds.has(proposal.id)) {
        try {
          fs.unlinkSync(shardPath);
        } catch {
          // already gone — idempotent, mirrors the lock cleanup below
        }
      }
    }

    // A `next` proposal that is NEW, or already had a shard mirror, gets its OWN file atomically — MIRRORED alongside
    // the blob write below, never instead of it, so every existing reader keeps seeing the same population. Promoting
    // an UNTOUCHED legacy entry is a migration, not a side effect of an unrelated write.
    for (const proposal of next) {
      const isNew = !currentIds.has(proposal.id);
      const prior = shards.get(proposal.id);
      if (isNew || prior) {
        const text = JSON.stringify(proposal, null, 2);
        const shardPath = proposalShardPath(registryPath, proposal.id);
        if (prior && prior.path === shardPath && prior.text === text) continue;
        fs.mkdirSync(shardDir, { recursive: true });
        const tmpShardPath = `${shardPath}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmpShardPath, text, "utf8");
        fs.renameSync(tmpShardPath, shardPath);
      }
    }

    // ATOMIC WRITE: temp file plus rename (see this section's header). Live `fs.` lookups so a test can intercept
    // them. The blob always carries the WHOLE of `next`.
    const tmpPath = `${registryPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify({ proposals: next }, null, 2), "utf8");
    fs.renameSync(tmpPath, registryPath);
    return next;
}

/** A finite caller budget or a caller-owned terminal cancellation signal is mandatory; no implicit infinite wait. */
export async function updateProposalRegistryAsync(registryPath: string, update: (current: Proposal[]) => Proposal[] | null,
  opts: UpdateProposalRegistryOpts): Promise<Proposal[] | null> {
  if ((opts.maxWaitMs === undefined && !opts.signal) ||
      (opts.maxWaitMs !== undefined && (!Number.isFinite(opts.maxWaitMs) || opts.maxWaitMs < 0))) {
    throw new Error("asynchronous proposal registry update requires a finite budget or owned cancellation signal");
  }
  const release = await acquireProposalRegistryLockAsync(registryPath, opts);
  try {
    if (opts.signal?.aborted) registryWaitRefusal(opts, "cancelled", `${registryPath}.lock`);
    return updateLockedProposalRegistry(registryPath, update);
  } finally {
    await release();
  }
}

// ── W1-T241: the ONE atomic-write helper for the daemon draft rung's cache PAIR ───────────
//
// The two caches used to be written as independent, torn-write-prone calls, and the PAIR was not atomic. Each now
// lands via a temp file plus `renameSync`, and the renames commit in a FIXED order: drafts before attempts. THE
// INVARIANT THAT BUYS: the only one-sided state a crash can land is a fresh draft with no attempts entry, which
// {@link proposalsNeedingDraft} stops selecting. Never the reverse — an attempt with no draft would throttle that
// cause FOREVER.
export function writeDraftAttemptPair(draftsPath: string, attemptsPath: string, nextDrafts: DraftCache, nextAttempts: DraftAttemptCache): void {
  const draftsTmpPath = `${draftsPath}.tmp-${process.pid}-${Date.now()}`;
  const attemptsTmpPath = `${attemptsPath}.tmp-${process.pid}-${Date.now()}`;
  // Both temp files are fully staged BEFORE either commits (see this section's header). Live `fs.` property lookups,
  // never destructured imports, so a test's `t.mock.method(fs, ...)` intercepts.
  fs.writeFileSync(draftsTmpPath, JSON.stringify(nextDrafts, null, 2), "utf8");
  fs.writeFileSync(attemptsTmpPath, JSON.stringify(nextAttempts, null, 2), "utf8");
  fs.renameSync(draftsTmpPath, draftsPath);
  fs.renameSync(attemptsTmpPath, attemptsPath);
}

/**
 * W1-T4118 — drop cached drafts whose proposal has left the registry. The cache had writers and no collector:
 * on 2026-09-23 482 of 728 drafts (8.5 MB) were orphans every inbox read still parsed. Runs under the registry's
 * own lock, against the blob-plus-shard population that lock guards, and lands by temp file plus rename.
 */
export function pruneOrphanedDrafts(draftsPath: string, registryPath: string): { count: number; bytesBefore: number; bytesAfter: number } | undefined {
  const blob = parseProposalRegistryResult(fs.existsSync(registryPath) ? fs.readFileSync(registryPath, "utf8") : undefined);
  if (blob.kind !== "ok" || !fs.existsSync(draftsPath)) return undefined;
  let result: { count: number; bytesBefore: number; bytesAfter: number } | undefined;
  updateProposalRegistry(registryPath, (current) => {
    const raw = fs.readFileSync(draftsPath, "utf8");
    const drafts = parseDraftCache(raw);
    const live = new Set(current.map((p) => p.id));
    const kept = Object.fromEntries(Object.entries(drafts).filter(([id]) => live.has(id)));
    const count = Object.keys(drafts).length - Object.keys(kept).length;
    result = { count, bytesBefore: Buffer.byteLength(raw), bytesAfter: Buffer.byteLength(raw) };
    if (count > 0) {
      const text = JSON.stringify(kept, null, 2);
      writeAtomic(draftsPath, text);
      result.bytesAfter = Buffer.byteLength(text);
    }
    return null; // the registry itself is never rewritten here
  });
  return result;
}

async function readFileIfExistsAsync(path: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(path, "utf8");
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
}

/** {@link updateProposalRegistry}'s lock, awaiting between polls; resolves to its release. */
async function acquireProposalRegistryLockAsync(registryPath: string, opts: UpdateProposalRegistryOpts = {}): Promise<() => Promise<void>> {
  const lockPath = `${registryPath}.lock`;
  const maxWaitMs = opts.maxWaitMs ?? (opts.signal ? Infinity : 2000);
  const pollIntervalMs = opts.pollIntervalMs ?? 20;
  const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
  await fs.promises.mkdir(dirname(lockPath), { recursive: true });
  const deadline = systemClock.now() + maxWaitMs;
  let holder: RegistryLockInfo | undefined;
  let reportedIdentity: string | undefined;
  let measurement: { held_ms: number } | undefined;
  let measurementState: { kind: "missing" | "observed" | "unreadable" };
  try {
    const value = JSON.parse(await fs.promises.readFile(`${registryPath}.lock-hold.json`, "utf8"));
    if (!Number.isFinite(value.held_ms) || value.held_ms < 0) throw new Error("invalid hold measurement");
    measurement = value;
    measurementState = { kind: "observed" };
  } catch (error) {
    measurementState = { kind: isEnoent(error) ? "missing" : "unreadable" };
  }
  const waitingAt = systemClock.now();
  const check = () => {
    if (opts.signal?.aborted) registryWaitRefusal(opts, "cancelled", lockPath, holder);
    if (systemClock.now() >= deadline) registryWaitRefusal(opts, "deadline", lockPath, holder, maxWaitMs);
  };
  let acquired!: { dev: number; ino: number; contents: string };
  for (;;) {
    check();
    try {
      const handle = await fs.promises.open(lockPath, "wx");
      const identity = fs.fstatSync(handle.fd);
      const contents = JSON.stringify({ pid: process.pid, host: hostname(), startedAt: systemClock.iso() });
      try {
        try { await handle.writeFile(contents); }
        finally { await handle.close(); }
      } catch (error) {
        // A failed publication is ours to clean only if the pathname still names our descriptor's file.
        // A reclaimer's replacement is not ours, even when writing the original lock failed.
        try {
          if (registryLockStillOurs(lockPath, identity, raw => raw === "" || raw === contents)) fs.unlinkSync(lockPath);
        } catch (cleanup) {
          opts.log?.("proposal_registry.lock_creation_cleanup_failed", { lock_path: lockPath, reason: String(cleanup) });
        }
        throw error;
      }
      acquired = { dev: identity.dev, ino: identity.ino, contents };
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // The shared reclamation predicate stays synchronous; collect its portable identity inputs off the loop.
      const starts = new Map<number, number | null>();
      const getStart = opts.getProcessStartTime ?? ((pid: number) => starts.get(pid) ?? null);
      if (!opts.getProcessStartTime) {
        const held = parseRegistryLockInfo(await readFileIfExistsAsync(lockPath) ?? "");
        for (const pid of new Set([1, ...(held ? [held.pid] : [])])) {
          starts.set(pid, await registryProcessStartTimeAsync(pid));
        }
      }
      const result = reclaimStaleLock(lockPath, {
        parseHolder: parseRegistryLockInfo,
        isStale: (held) => isHolderStale(held, { isPidAlive: isAlive, getProcessStartTime: getStart }),
        onLostReclaim: opts.onLostReclaim,
        beforeDelete: opts.__beforeReclaimDelete,
      });
      if (result.outcome === "live") {
        holder = result.holder;
        check();
        const identity = JSON.stringify(holder);
        if (identity !== reportedIdentity && (!measurement || systemClock.now() - waitingAt > measurement.held_ms)) {
          opts.log?.(measurement ? "proposal_registry.lock_wait_long" : "proposal_registry.lock_measurement_unavailable",
            { lock_path: lockPath, holder, measurement: measurementState.kind, observed_hold_ms: measurement?.held_ms ?? null });
          reportedIdentity = identity;
        }
        try {
          await waitForRegistryPoll(Math.min(pollIntervalMs, deadline - systemClock.now()), undefined, { signal: opts.signal });
        } catch (error) {
          if (opts.signal?.aborted !== true) throw error;
          check();
        }
      }
    }
  }
  const started = systemClock.now();
  const ownedPath = resolvePath(lockPath);
  ownedAsyncRegistryLocks.add(ownedPath);
  const release = async () => {
    try {
      recordRegistryHold(registryPath, started, opts);
    } finally {
      ownedAsyncRegistryLocks.delete(ownedPath);
      try {
        if (registryLockStillOurs(lockPath, acquired, raw => raw === acquired.contents)) fs.unlinkSync(lockPath);
      } catch (error) {
        if (!isEnoent(error)) opts.log?.("proposal_registry.lock_release_unavailable", { lock_path: lockPath, reason: String(error) });
      }
    }
  };
  // Cancellation/deadline can arrive during async open/write/close. Do not run the update afterwards.
  try { check(); } catch (error) { await release(); throw error; }
  return release;
}

/** W1-T9443: {@link pruneOrphanedDrafts} with every read awaited. Only an orphan takes the lock, and it looks again
 *  under it; `undefined` when it did not look. */
export async function pruneOrphanedDraftsAsync(
  draftsPath: string,
  registryPath: string,
  reader: ProposalShardReader,
  opts: UpdateProposalRegistryOpts = {},
): Promise<{ count: number; bytesBefore: number; bytesAfter: number } | undefined> {
  const look = async (): Promise<{ raw: string; drafts: DraftCache; orphans: number } | undefined> => {
    const blob = parseProposalRegistryResult(await readFileIfExistsAsync(registryPath));
    if (blob.kind !== "ok") return undefined;
    const raw = await readFileIfExistsAsync(draftsPath);
    if (raw === undefined) return undefined;
    const shards = await reader.refresh();
    const live = new Set([...blob.proposals.map((p) => p.id), ...shards.keys()]);
    const drafts = parseDraftCache(raw);
    const orphans = Object.keys(drafts).filter((id) => !live.has(id)).length;
    return { raw, drafts: Object.fromEntries(Object.entries(drafts).filter(([id]) => live.has(id))), orphans };
  };
  const first = await look();
  if (!first || first.orphans === 0) {
    return first && { count: 0, bytesBefore: Buffer.byteLength(first.raw), bytesAfter: Buffer.byteLength(first.raw) };
  }
  const release = await acquireProposalRegistryLockAsync(registryPath, opts);
  try {
    const held = await look();
    if (!held) return undefined;
    const bytesBefore = Buffer.byteLength(held.raw);
    if (held.orphans === 0) return { count: 0, bytesBefore, bytesAfter: bytesBefore };
    const text = JSON.stringify(held.drafts, null, 2);
    await writeAtomicAsync(draftsPath, text);
    return { count: held.orphans, bytesBefore, bytesAfter: Buffer.byteLength(text) };
  } finally {
    await release();
  }
}

/** `state/inbox-reopened-keys.json` (W1-T2566) — one entry per proposal id this host has re-opened. ⚠ KEYED ON
 *  PROPOSAL ID, NEVER A GLOBAL "MIGRATION DONE" FLAG: W1-T2564 chose a closure flag because every boot runs it, so a
 *  fresh host recovers with no operator step, and a per-id marker preserves that where one global flag would not. */
export interface ReopenedKeysCache {
  [proposalId: string]: string;
}

/** Parse a {@link ReopenedKeysCache}; `{}` on missing or malformed input. An unreadable marker must mean "nothing
 *  re-opened yet", so the host still recovers, never a crash on the boot path. */
export function parseReopenedKeysCache(text: string | undefined): ReopenedKeysCache {
  if (!text) return {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const out: ReopenedKeysCache = {};
    for (const [id, at] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof at === "string") out[id] = at;
    }
    return out;
  } catch {
    // Deliberate: a malformed marker file re-opens each id once more rather than failing the boot. Losing the marker
    // costs one extra attempt per id; failing the boot costs the fleet.
    return {};
  }
}

/** W1-T2566 — record the ids just re-opened, preserving any stamp already present so a re-read never moves an
 *  existing entry's time. Pure: returns the next cache, mutating nothing. */
export function markReopened(current: ReopenedKeysCache, ids: readonly string[], at: string): ReopenedKeysCache {
  const next: ReopenedKeysCache = { ...current };
  for (const id of ids) if (next[id] === undefined) next[id] = at;
  return next;
}

/** W1-T2566 — commit the marker with the same stage-then-rename discipline, so a torn write can never leave a
 *  half-written marker that parses as "everything already re-opened". */
export function writeReopenedKeys(path: string, next: ReopenedKeysCache): void {
  const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmpPath, path);
}

/** Parse a {@link DraftCache} JSON blob; `{}` on missing/malformed input. */
export function parseDraftCache(text: string | undefined): DraftCache {
  if (!text) return {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    return raw as DraftCache;
  } catch {
    return {};
  }
}

/** Drop one proposal's cached draft — the invalidation `rmd reframe` applies so the next pass re-drafts rather than
 *  re-surfacing the candidate just objected to. A no-op when none is cached. */
export function invalidateDraft(drafts: DraftCache, proposalId: string): DraftCache {
  const next: DraftCache = { ...drafts };
  delete next[proposalId];
  return next;
}

/** W1-T190 (round 2): heal a drifted registry entry rather than merely work around it. The read-side override in
 *  {@link classifyProposal} stops a misclassification, but the drifted row would sit there forever, so pruning it
 *  lets any OTHER consumer see the corrected state. A no-op — same array reference, empty `prunedIds` — when nothing
 *  needs healing. */
export function pruneRatifiedProposals(
  proposals: Proposal[],
  classifications: InboxClassification[],
): { proposals: Proposal[]; prunedIds: string[] } {
  const ratifiedIds = new Set(classifications.filter((c) => c.state === "ratified").map((c) => c.proposalId));
  if (ratifiedIds.size === 0) return { proposals, prunedIds: [] };
  const prunedIds = proposals.filter((proposal) => ratifiedIds.has(proposal.id) && !proposal.retainAfterRatification).map((proposal) => proposal.id);
  if (prunedIds.length === 0) return { proposals, prunedIds: [] };
  return {
    proposals: proposals.filter((proposal) => !prunedIds.includes(proposal.id)),
    prunedIds,
  };
}

// ── W1-T2455: THE DUPLICATE CHECK AT THE RATIFICATION SEAM ──────────────────────────────────
//
// `duplicateTitleViolations` (task-linter.ts) has been wired since W1-T1076, but TWO things keep it off this path:
// its severity is `warn` while `lintPlanCommand` only fails a task inside `if (blocking.length)`; and it is scoped to
// the `--base` pass and returns `{}` for the whole-plan one. So `rmd approve` can file a task for a defect that
// already shipped. W1-T2486 corrected a false third reason this comment used to give — `lint-plan` IS required, but a
// `warn` never enters the `blocking` array. IT KEYS ON THE DRAFTED SHARD SLUG, NEVER ON THE PROPOSAL, because eleven
// board-review summaries read near-identically yet are legitimately distinct. HONEST RECALL: a LEXICAL check misses
// drafts in other words, and no cutoff is invented to reach them.
// Why: the measured 2026-08-29 scores and the named residue — docs/forensics/inbox.md.

/** The slug stem of each shard a drafted fragment would be filed as — the SAME stems {@link ratificationShardFiles}
 *  emits, so the check scores what would land on disk. PLACEHOLDER-TOLERANT BY NECESSITY: at approve time the
 *  fragment still carries `NEW-<n>` ids, so `shardSlugFromPath` scored 0 of 32. This reads the stem after the FIRST
 *  `-`. */
export function draftedShardSlugs(fragmentYaml: string): DuplicateCorpusEntry[] {
  const shards = ratificationShardFiles(fragmentYaml);
  if (!shards.ok) return []; // an unsplittable fragment is refused by the writer, not here
  const out: DuplicateCorpusEntry[] = [];
  for (const f of shards.files) {
    // The id is read from the shard's OWN contents, never guessed off the path: a lazy `<id>-` regex splits
    // `NEW-1-<slug>` after "NEW" and leaves "1-" glued to the stem, perturbing every score.
    const id = /^\s*-\s*id:\s*(\S+)/m.exec(f.contents)?.[1];
    const prefix = id ? `plan/tasks.d/${id}-` : undefined;
    if (!prefix || !f.relPath.startsWith(prefix)) continue;
    const stem = f.relPath.slice(prefix.length).replace(/\.ya?ml$/, "");
    if (stem) out.push({ id: f.relPath, text: stem });
  }
  return out;
}

/** One drafted shard that duplicates something already filed. */
export interface DraftedDuplicate {
  /** The shard path this fragment would have written. */
  draftedPath: string;
  /** The already-filed task id it duplicates. */
  duplicateOf: string;
  score: number;
}

/** The similarity at which an APPROVAL is refused as a duplicate. It refuses, where the plan lint and the learnings check
 *  only warn at `DEFAULT_DUPLICATE_CUTOFF` (0.2), so it needs stronger evidence. MEASURED 2026-12-24 over the slugs of
 *  9,076 filed tasks: 28% match another at 0.2 and 11% at 0.4; of 120 recorded duplicate pairs 30 reach 0.2 and 26 reach
 *  0.4. Of 43 refused approvals 40 score below 0.4, and none of the 15 read by hand was a duplicate. */
export const APPROVAL_DUPLICATE_CUTOFF = 0.4;

/** The FIRST drafted shard at or above the cutoff, or `undefined`. Pure. AN EMPTY `corpus` YIELDS `undefined`, never
 *  a refusal — a corpus-build failure must not block a ratification. */
export function draftedDuplicate(
  fragmentYaml: string,
  corpus: readonly DuplicateCorpusEntry[],
  opts: { cutoff?: number; k?: number } = {},
): DraftedDuplicate | undefined {
  if (corpus.length === 0) return undefined;
  const cutoff = opts.cutoff ?? APPROVAL_DUPLICATE_CUTOFF;
  const k = opts.k ?? DUPLICATE_SLUG_SHINGLE_K;
  for (const candidate of draftedShardSlugs(fragmentYaml)) {
    const match = bestNearDuplicate(candidate, corpus, { k });
    if (match && match.score >= cutoff) {
      return { draftedPath: candidate.id, duplicateOf: match.id, score: match.score };
    }
  }
  return undefined;
}

/** The refusal text a {@link DraftedDuplicate} produces — the score, the cutoff, the filed id, what the check
 *  compares, and the two answers that change its result. Never "file less work". */
export function draftedDuplicateRefusal(proposalId: string, dup: DraftedDuplicate, cutoff = APPROVAL_DUPLICATE_CUTOFF): string {
  return (
    `${proposalId} would file ${dup.draftedPath}, which scores ${dup.score.toFixed(2)} ` +
    `(>= cutoff ${cutoff}) against ${dup.duplicateOf} — a task record already on origin/main. ` +
    `Ratifying it would mint a second task for work that is already filed. This check ` +
    `compares only the words of the two file names, which come from the titles, and reads nothing else in ` +
    `the draft. If ${dup.duplicateOf} covers the work, RETIRE the proposal. If it does not, REDRAFT it with a ` +
    `title that says what ${dup.duplicateOf} does not cover. Never answer this by deleting a proof or narrowing files:.`
  );
}

// ── rmd approve — one bit ratifies through the gate (MASTER-PLAN P25 ii, W1-T111) ────────
//
// APPROVE = one bit: the thumbs-up INITIATES the plan PR carrying the pre-drafted, lint-clean tasks plus the RATIFIED
// stamp. {@link approveProposal} is the pure DECISION; the side effects are injected via {@link RatifyGateway},
// mirroring escalate.ts's `IssueGateway` split. W1-T2456 correction: this used to cite a §12 rule 15 the doctrine
// does not carry — rule 27 permits automatic filing outright. The approve bit initiates; the gate still reviews.

/** The fragment and stamp a READY classification carries. The shard writer re-lints the materialized
 *  fragment and applies only mechanical repairs before filing. */
export interface RatificationPayload {
  proposalId: string;
  fragmentYaml: string;
  stampLine: string;
}

/** Git and GitHub side effects `approveProposal` drives. Each is called AT MOST ONCE on a READY classification not
 *  resuming a prior push; a non-ready classification calls neither. */
export interface RatifyGateway {
  /** File the fragment as one `plan/tasks.d/` shard per task — NEVER an append to plan/tasks.yaml, which
   *  `monolith-filing` refuses for a new id — plus the stamp, in ONE branch and commit. */
  createRatificationBranch(payload: RatificationPayload): string;
  /** Open the plan PR for the pushed branch. Returns its URL. Skipped when `findExistingPr` already found one (ADOPT)
   *  — a found PR is never re-created. */
  openPlanPr(branch: string, proposalId: string): string;

  /** OPTIONAL (W1-T903 iii). The branch a PRIOR run of this proposal pushed, CONFIRMED still on the remote. Omitting
   *  it is exactly the pre-W1-T903 path: straight through to `createRatificationBranch`. */
  findPushedBranch?(proposalId: string): string | undefined;

  /** OPTIONAL (W1-T903 ii/iii). True when a PR already exists for `branch`, checked BEFORE anything is created, so a
   *  prior run's server-side success is ADOPTED rather than duplicated. */
  findExistingPr?(branch: string): { prUrl: string; prNumber: number } | undefined;

  /** OPTIONAL (W1-T903 iii/vi). COMPLETE an already-pushed branch carrying no PR, with NO new commit, re-push or
   *  re-mint. Called only when a branch was found and no PR was. */
  completeRatificationBranch?(branch: string, proposalId: string): string;

  /** W1-T4338. Write `.claude/skills/<name>/SKILL.md` on a fresh branch, commit and push it, and return the branch —
   *  the skill-draft twin of {@link createRatificationBranch}. A gateway without it cannot approve a skill draft. */
  writeSkillFile?(proposalId: string, skillFile: SkillFilePayload): string;

  /** W1-T4437(i/ii): join another approve run's OPEN, not-yet-queued plan PR in this pass.
   *  Consult only after {@link findPushedBranch} misses: own-push resumption always wins.
   *  Avoids six simultaneous ratify PRs conflicting pairwise. Absent/undefined creates a new branch. */
  findJoinablePr?(): { branch: string; prUrl: string; prNumber?: number } | undefined;

  /** After {@link findJoinablePr} succeeds, add shards/stamp as ONE NEW COMMIT, never amend/squash (iii).
   *  Returns that branch; W1-T9161 non-fast-forward returns undefined and opens an own PR, without retry.
   *  W1-T4706 rebuilds `prUrl`'s body over the whole joined branch. */
  joinRatificationBranch?(branch: string, payload: RatificationPayload, prUrl: string): string | undefined;
}

export type ApproveResult =
  | {
      ok: true;
      proposalId: string;
      branch: string;
      prUrl: string;
      /** W1-T903 design (v): from the REST response when freshly created/adopted, or parsed off `prUrl` for a legacy
       *  gateway that only ever returned a bare url — `undefined` only when neither source yields a usable integer. */
      prNumber?: number;
      payload: RatificationPayload;
      /** W1-T903: true when this PR was ADOPTED from a prior run rather than opened by this one —
       *  `createRatificationBranch`/`openPlanPr` were both skipped. */
      adopted?: boolean;
      /** W1-T4437: true when this proposal's payload landed as a new commit on an ALREADY-OPEN plan
       *  PR from a DIFFERENT approve run of this same pass — `createRatificationBranch`/`openPlanPr`
       *  were both skipped in favour of {@link RatifyGateway.joinRatificationBranch}. */
      joined?: boolean;
    }
  | {
      ok: false;
      proposalId: string;
      state: InboxState;
      refusal: string;
      /** W1-T2455: the already-filed task id this proposal's draft duplicates, when THAT is why it was refused.
       *  Absent on every other refusal, so a reader can tell the two apart without parsing `refusal` prose. */
      duplicateOf?: string;
    };

/** GitHub's PR url is always `.../pull/<number>`. `undefined` on anything else, never a thrown parse error: a legacy
 *  url degrades to "no number recorded" rather than blocking the ratification. */
function prNumberFromUrl(url: string): number | undefined {
  const n = Number(url.match(/\/pull\/(\d+)/)?.[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** W1-T903 (vii): a rate-limit-classified PR-create failure is described as THROTTLED — the branch survived, the pull
 *  request is missing, a plain re-run resumes it — never a bare failure that reads as "nothing happened". Any other
 *  failure keeps its message UNCHANGED, and the caller's `approve.error` line carries this text verbatim. */
export function describeApproveGatewayError(e: unknown, proposalId: string, branch: string): string {
  const message = String((e as Error)?.message ?? e);
  if (!isGhRateLimitError(e)) return message;
  return (
    `rmd approve: PR create throttled (GitHub rate limit) — branch ${branch} is pushed and its ` +
    `pull request is still missing; nothing was lost. Re-run 'rmd approve ${proposalId}' to ` +
    `resume it — no new branch will be pushed. Original error: ${message}`
  );
}

/** Human-readable reason a classification cannot be approved right now — every non-ready or deferred state names ITS
 *  failing predicate(s)/trigger, never a bare refusal. */
export function refusalReason(c: InboxClassification): string {
  if (c.state === "ready") return "";
  if (c.state === "ratified") {
    return `${c.proposalId} is already RATIFIED (the ledger carries ratify.approved for it) — no further approve action is possible`;
  }
  if (c.state === "retired") {
    return `${c.proposalId} is RETIRED (${c.retiredReason ?? "referent resolved"}) — never approvable`;
  }
  if (c.state === "declined") {
    return `${c.proposalId} is DECLINED (${c.declinedReason ?? "declined by an operator"}) — never approvable`;
  }
  if (c.state === "deferred_with_trigger") {
    return `${c.proposalId} is DEFERRED-WITH-TRIGGER (trigger not fired: ${c.trigger?.description ?? "unnamed trigger"}) — never approvable`;
  }
  if (c.state === "drafting") {
    return `${c.proposalId} is currently DRAFTING (spawned ${c.draftSpawnedAt ?? "unknown time"}) — not yet approvable`;
  }
  const reasons = c.reasons.map((r) => `[${r.predicate}] ${r.detail}`).join("; ");
  return `${c.proposalId} is NOT READY — ${reasons || "no drafted candidate available yet"}`;
}

export interface RatifyLedgerDeps {
  ledgerPath: string;
  runId: string;
  /** W1-T2455: already-filed task records to score this proposal's drafted slugs against, built by the caller.
   *  OMITTED or EMPTY means the check does not run — it never blocks on its own blindness. */
  duplicateCorpus?: readonly DuplicateCorpusEntry[];
  /** W1-T9252: where to mirror an operator action onto the item's thread (the inbox thread store). Absent, the
   *  verb writes its ledger row alone and the daemon's live tail mirrors it later. */
  threadStorePath?: string;
  causalScope?: InboxCausalScope;
  input?: InboxInputReference;
  inputId?: string;
  /** Reports a thread-store write that failed; the verb never does. */
  log?: (step: string, extra: Record<string, unknown>) => void;
}

/**
 * `rmd approve <P##>` — valid ONLY for a READY classification. Anything else is REFUSED, naming the state, with ZERO
 * gateway calls: a bit on a non-ready item initiates NOTHING. On a READY classification with no prior push,
 * `createRatificationBranch` then `openPlanPr` run exactly once each, carrying the cached draft for
 * post-materialization re-lint at the shard writer. W1-T903
 * (iii): when `findPushedBranch` names a prior run's branch, an existing PR is checked for FIRST, so a found PR is
 * ADOPTED and a branch without one is COMPLETED. Exactly one `ratify.*` line per outcome, and `ratify.approved` only
 * after a pull request is confirmed to exist — never on a thrown gateway error.
 */
export function approveProposal(
  classification: InboxClassification,
  gateway: RatifyGateway,
  deps: RatifyLedgerDeps,
): ApproveResult {
  // W1-T4338: a skill draft carries its file, not a task fragment, so it takes neither the draft requirement nor the
  // duplicate-filing check below — both are about minting tasks. Everything after branch creation is shared.
  const skillFile = classification.state === "ready" ? classification.skillFile : undefined;
  // A skill draft staged before W1-T4338 carries no file, so approving it would file a TASK about the skill instead
  // of writing it. The workshop's next pass backfills the file onto a procedure-keyed id; a legacy run-set id has no
  // successor to gain one and is for the operator to decline.
  const skillFileMissing =
    classification.state === "ready" && !skillFile && classification.proposalId.startsWith(SKILL_DRAFT_ID_PREFIX);
  const skillRefusal = skillFileMissing
    ? `${classification.proposalId} is a skill draft staged without its skill file — approving it would file a task ` +
      "instead of writing the skill; let the skill workshop re-stage it, which adds the file, or decline it"
    : skillFile && !gateway.writeSkillFile
      ? `${classification.proposalId} is a skill draft, and this gateway cannot write a skill file`
      : skillFile && !approvedSkillRelPath(skillFile.name)
        ? `${classification.proposalId}'s skill name ${JSON.stringify(skillFile.name)} is not a single safe path segment`
        : skillFile
          ? skillEvalApprovalRefusal(classification.proposalId, skillFile.markdown, classification.skillEval)
          : undefined;
  if ((!skillFile && (classification.state !== "ready" || !classification.draft)) || skillRefusal) {
    const refusal = skillRefusal ?? refusalReason(classification);
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId,
      task_id: classification.proposalId,
      step: "ratify.approve_refused",
      state: classification.state,
      reason: refusal,
    });
    return { ok: false, proposalId: classification.proposalId, state: classification.state, refusal };
  }
  const draft = classification.draft;
  // W1-T2455: a READY proposal whose DRAFT would re-file work already on origin/main is refused HERE, with ZERO
  // gateway calls. BLOCKING ON THIS PATH ONLY: the same check stays `warn` for the whole-plan pass, where promoting
  // it would redden long-open siblings. Ratification MINTS, and a mint is not something a later reader can undo
  // cheaply.
  const dup = !skillFile && draft ? draftedDuplicate(draft.fragmentYaml, deps.duplicateCorpus ?? []) : undefined;
  if (dup) {
    const refusal = draftedDuplicateRefusal(classification.proposalId, dup);
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId,
      task_id: classification.proposalId,
      step: "ratify.approve_refused",
      state: classification.state,
      reason: refusal,
      duplicate_of: dup.duplicateOf,
      drafted_path: dup.draftedPath,
      score: dup.score,
    });
    return { ok: false, proposalId: classification.proposalId, state: classification.state, refusal, duplicateOf: dup.duplicateOf };
  }
  const payload: RatificationPayload = {
    proposalId: classification.proposalId,
    fragmentYaml: draft && classification.proposal
      ? carryRatificationRationale(draft.fragmentYaml, classification.proposal, draft.stampLine)
      : draft?.fragmentYaml ?? "",
    stampLine: draft?.stampLine ?? "",
  };

  const resumeBranch = gateway.findPushedBranch?.(classification.proposalId);
  const adopted = resumeBranch !== undefined ? gateway.findExistingPr?.(resumeBranch) : undefined;
  // W1-T4437: joining someone else's open PR is considered ONLY when this proposal has no history
  // of its OWN to resume, and never for a skill draft (which carries a file, not a plan fragment, and
  // opens its own `chore(skill):`-titled PR) — resuming/skill-writing above always wins.
  const joinable = resumeBranch === undefined && !skillFile ? gateway.findJoinablePr?.() : undefined;

  let branch: string | undefined;
  let joinedPr: typeof joinable;
  if (adopted) {
    branch = resumeBranch as string;
  } else if (resumeBranch !== undefined && gateway.completeRatificationBranch) {
    branch = gateway.completeRatificationBranch(resumeBranch, classification.proposalId);
  } else if (joinable !== undefined && gateway.joinRatificationBranch !== undefined) {
    branch = gateway.joinRatificationBranch(joinable.branch, payload, joinable.prUrl); // W1-T9161: undefined = lost the push
    joinedPr = branch === undefined ? undefined : joinable;
  }
  branch ??= skillFile && gateway.writeSkillFile ? gateway.writeSkillFile(classification.proposalId, skillFile) : gateway.createRatificationBranch(payload);

  let prUrl: string;
  let prNumber: number | undefined;
  if (adopted) {
    prUrl = adopted.prUrl;
    prNumber = adopted.prNumber;
  } else if (joinedPr) {
    prUrl = joinedPr.prUrl;
    prNumber = joinedPr.prNumber;
  } else {
    try {
      prUrl = gateway.openPlanPr(branch, classification.proposalId);
    } catch (e) {
      throw new Error(describeApproveGatewayError(e, classification.proposalId, branch), { cause: e as Error });
    }
    prNumber = prNumberFromUrl(prUrl);
  }

  appendLedger(deps.ledgerPath, {
    run_id: deps.runId,
    task_id: classification.proposalId,
    step: "ratify.approved",
    pr_url: prUrl,
    pr_number: prNumber,
    branch,
    ...(skillFile ? { skill_file: approvedSkillRelPath(skillFile.name) } : {}),
    ...(joinedPr ? { joined: true } : {}),
  });
  return {
    ok: true,
    proposalId: classification.proposalId,
    branch,
    prUrl,
    prNumber,
    payload,
    ...(adopted ? { adopted: true } : {}),
    ...(joinedPr ? { joined: true } : {}),
  };
}

export function approvePrTitle(proposalId: string): string {
  return fitConventionalTitle(`chore(plan): ratify ${proposalId} via rmd approve`).header;
}

/** The harness-authored commit message for a ratification branch — never the LLM. Carries NO `Remudero-Task:`
 *  trailer: this is a plan-FILING PR, and `findMergedByTrailer` (lib/status.ts) would mark a never-built task
 *  complete on merge. Uses `buildPlanPrCommitMessage` so the stamp is WRAPPED, never spliced raw (#387). */
export function approveCommitMessage(payload: RatificationPayload): string {
  return buildPlanPrCommitMessage({
    scope: "plan",
    subject: `ratify ${payload.proposalId} via rmd approve`,
    extraBody: [
      payload.stampLine,
      "",
      "The operator's one-bit approve initiated this PR (MASTER-PLAN P25 ii, W1-T111), carrying " +
        "the pre-drafted, lint-clean tasks + the RATIFIED stamp verbatim. The gate still reviews " +
        "(ci + remudero-review); nothing auto-merges without it.",
    ].join("\n"),
    // No taskId ⇒ no Remudero-Task trailer — see the doc comment above.
  });
}

// ── Real-world ratification writers (plain text composition, harness-owned) ──────────────

/** Preserve main's shard slug convention: 696 shards measured median 37, p95 57, max 72. */
const SHARD_SLUG_MAX_LEN = 72;

/** One ratification shard: where it goes, and the exact YAML that goes there. */
export interface RatificationShardFile {
  /** Repo-relative, `plan/tasks.d/<id>-<kebab-slug>.yaml` — the shape `monolith-filing` names. */
  relPath: string;
  /** A SINGLE-ELEMENT YAML list holding this task's authored block, verbatim. */
  contents: string;
}

/**
 * One `plan/tasks.d/` shard per task; the former monolith append first met `monolith-filing` at ratification.
 * Split at column-zero `- `, NEVER reserialize authored YAML. An unreadable `- id:` refuses the fragment:
 * guessing a filename would prevent lint-plan from matching the task.
 */
export function ratificationShardFiles(
  fragmentYaml: string,
): { ok: true; files: RatificationShardFile[] } | { ok: false; reason: string } {
  const text = (fragmentYaml ?? "").replace(/\s*$/, "");
  if (!text.trim()) return { ok: false, reason: "the drafted fragment is empty — nothing to file" };
  const blocks: string[] = [];
  for (const line of text.split("\n")) {
    if (/^- /.test(line)) blocks.push(line);
    else if (blocks.length > 0) blocks[blocks.length - 1] += `\n${line}`;
    else if (line.trim()) {
      return { ok: false, reason: `the fragment does not begin with a top-level "- " task entry (saw: ${line.slice(0, 60)})` };
    }
  }
  if (blocks.length === 0) return { ok: false, reason: "the fragment carries no top-level task entries" };

  const files: RatificationShardFile[] = [];
  for (const block of blocks) {
    const id = /^- id:\s*(\S+)/m.exec(block)?.[1];
    if (!id) return { ok: false, reason: `a drafted task block carries no readable "- id:" line (starts: ${block.slice(0, 60)})` };
    // The title is the slug's source. A block with none still files — under the id alone — since the id is what
    // `monolith-filing` matches on and the slug is readability.
    const title = /^\s+title:\s*(.*)$/m.exec(block)?.[1] ?? "";
    // The cap is the SHARD convention's, not the docket's; the trailing-hyphen trim is this writer's own, since
    // `slug` strips edges BEFORE slicing and a cut can land on a separator.
    const stem = draftShardSlug(title);
    files.push({ relPath: `plan/tasks.d/${id}${stem ? `-${stem}` : ""}.yaml`, contents: `${block.replace(/\s*$/, "")}\n` });
  }
  return { ok: true, files };
}

/** W1-T18636: why one approve outcome refused the DRAFT, or undefined when the cause lies elsewhere (an id reservation, a time
 *  limit, an unmerged dependency). `again` is whether this draft was refused before: a plan-PR preflight can be red because of
 *  main, so its first refusal of a draft proves nothing about the draft. */
export function draftRefusalReason(row: Record<string, unknown>, again: boolean): string | undefined {
  const reason = String(row.error ?? row.reason ?? "");
  const drafts = row.step === "ratify.approve_refused"
    ? typeof row.duplicate_of === "string" || (row.state === "not_ready" && reason.includes("draft-unclean:"))
    : row.step === "approve.error" && (/refusing to file |the draft would land an unminted task id/.test(reason) ||
      (again && /plan-PR preflight refused /.test(reason)));
  return drafts ? reason.slice(0, 4000) : undefined;
}

/** Whether an approve stopped before it read the draft: main moved while it started, or a plan repository did not answer.
 *  Such a failure says nothing about the draft, so it is not a refusal of it. */
export function approveStoppedBeforeDraft(row: Record<string, unknown>): boolean {
  return row.step === "approve.error" && /— the base is stale —|^plan destination is unreadable at /.test(String(row.error ?? ""));
}

/** Injectable filesystem for {@link writeRatificationShards}, testable without a worktree. */
export interface ShardWriteFs {
  mkdirSync: (dir: string, opts: { recursive: true }) => unknown;
  writeFileSync: (path: string, data: string, enc: "utf8") => void;
}

type RatificationProvenance = Pick<Proposal, "id" | "summary" | "originatingItemId">;

function carryRatificationRationale(fragmentYaml: string, proposal: RatificationProvenance, stampLine: string): string {
  // Materializers rebuild payloads from fragment/id/stamp, so provenance must ride the fragment (W1-T5541).
  const run = /\(run ([^,)]+)/.exec(proposal.summary)?.[1];
  const epoch = /(?:^|-)(\d{13})(?:-|$)/.exec(run ?? proposal.id)?.[1];
  const date = epoch ? fixedClock(Number(epoch)).iso().slice(0, 10) : /RATIFIED (\d{4}-\d{2}-\d{2})/.exec(stampLine)?.[1];
  const source = proposal.originatingItemId ?? /https:\/\/github\.com\/[^\s,)]+\/pull\/\d+/.exec(proposal.summary)?.[0] ?? run ?? proposal.id;
  const provenance = `From the ${date ? `${date} ` : ""}${proposal.id.startsWith("followup:") ? "follow-up" : "proposal"} on ${source}, ratified via rmd approve:`;
  const document = parseDocument(fragmentYaml);
  if (!isSeq(document.contents)) return fragmentYaml;
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const node of document.contents.items) {
    if (!isMap(node) || !node.range) continue;
    const value: unknown = node.get("rationale");
    const rationale = typeof value === "string" && value.trim() ? value : proposal.summary;
    if (rationale.startsWith(`${provenance}\n`)) continue;
    const scalar = node.get("rationale", true);
    const pair = node.items.find((item) => isScalar(item.key) && item.key.value === "rationale");
    const rendered = stringifyYaml({ rationale: `${provenance}\n${rationale}` }, {
      defaultKeyType: "PLAIN",
      defaultStringType: /[\t ]$|\n{2,}$/.test(rationale) ? "QUOTE_DOUBLE" : "BLOCK_FOLDED",
      blockQuote: "folded", lineWidth: 96,
    }).trimEnd().slice("rationale: ".length).replace(/\n/g, "\n  ");
    if (isScalar(scalar) && scalar.range) {
      const end = scalar.range[1] + (fragmentYaml[scalar.range[1]] === "\n" ? 1 : 0);
      const space = fragmentYaml[scalar.range[0] - 1] === ":" ? " " : "";
      edits.push({ start: scalar.range[0], end, text: `${space}${rendered}\n` });
    } else if (pair && isScalar(pair.key) && pair.key.range) {
      const start = pair.key.range[1] + 1;
      const end = isNode(pair.value) && pair.value.range
        ? pair.value.range[1] : fragmentYaml.indexOf("\n", start);
      edits.push({ start, end: end < 0 ? fragmentYaml.length : end + (fragmentYaml[end] === "\n" ? 1 : 0), text: ` ${rendered}\n` });
    } else {
      edits.push({ start: node.range[1], end: node.range[1], text: `\n  rationale: ${rendered}\n` });
    }
  }
  let carried = fragmentYaml;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    carried = carried.slice(0, edit.start) + edit.text + carried.slice(edit.end);
  }
  return carried;
}

/** Repair only mechanical filing failures (proofs, sizing, W1-T8714's undeclared band, W1-T9039's drafted status), then
 *  lint as the push floor will. Ranges keep all other bytes. */
export function relintRatificationFragment(fragmentYaml: string, proposalId: string, facts: DraftRepoFacts = HARNESS_FACTS):
  | { ok: true; fragmentYaml: string }
  | { ok: false; reason: string } {
  const repaired = repairRatificationFragment(fragmentYaml, proposalId);
  if (!repaired.ok) return repaired;
  const violations: DraftLintViolation[] = [];
  try {
    for (const task of parseTasksFromYaml(repaired.fragmentYaml, `approve ${proposalId}`)) {
      violations.push(...filingBlockers(lintTask(task, draftSizingOptions(draftFilingLintOptions(facts), task)).violations, undefined, true), ...planGateProofViolations(task));
    }
  } catch (error) {
    return { ok: false, reason: `draft-parse: ${String((error as Error)?.message ?? error)}` };
  }
  if (violations.length) {
    return { ok: false, reason: violations.map((v) => `[${v.check}] ${v.message}`).join("; ") };
  }
  return repaired;
}

function repairRatificationFragment(draftYaml: string, proposalId: string):
  | { ok: true; fragmentYaml: string }
  | { ok: false; reason: string } {
  const fragmentYaml = queueDraftedBlockedTasks(draftYaml);
  const document = parseDocument(fragmentYaml);
  const tasks = isSeq(document.contents) ? document.contents.items : [];
  const parsed = (() => {
    try { return parseTasksFromYaml(fragmentYaml, `approve ${proposalId}`); }
    catch (error) { return { error: String((error as Error)?.message ?? error) }; }
  })();
  if (!Array.isArray(parsed)) return { ok: false, reason: `draft-parse: ${parsed.error}` };

  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const [taskIndex, task] of parsed.entries()) {
    const node = tasks[taskIndex];
    if (!isMap(node)) return { ok: false, reason: `draft-parse: ${task.id} has no YAML mapping` };
    const fields = node;
    const acceptance = fields.get("acceptance", true);
    const proofs = task.acceptance ?? [];
    const counts = new Map<string, number>();
    const claimCounts = new Map<string, number>();
    for (const criterion of proofs) {
      const proof = criterion.proof?.trim() ?? "";
      counts.set(proof, (counts.get(proof) ?? 0) + 1);
      const claim = criterion.claim?.trim() ?? "";
      claimCounts.set(claim, (claimCounts.get(claim) ?? 0) + 1);
    }
    if (isSeq(acceptance)) {
      for (const [index, criterion] of proofs.entries()) {
        const proof = criterion.proof?.trim() ?? "";
        if ((counts.get(proof) ?? 0) < 2 || !/^unit test: test\/[^\s]+\.test\.[cm]?[jt]s$/.test(proof)) continue;
        const criterionNode = acceptance.items[index];
        const proofNode = isMap(criterionNode) ? criterionNode.get("proof", true) : undefined;
        if (!isScalar(proofNode) || !proofNode.range || criterion.claim.trim().length === 0) continue;
        const claim = criterion.claim.trim();
        const title = (claimCounts.get(claim) ?? 0) > 1 ? `${claim} (${task.id} criterion ${index + 1})` : claim;
        edits.push({ start: proofNode.range[0], end: proofNode.range[1], text: JSON.stringify(`unit test: ${title}`) });
      }
    }

    const band = fields.get("band_meaning", true);
    const risk = fields.get("risk", true);
    if (task.risk === "high" && task.band_meaning === undefined && isScalar(risk) && risk.range) {
      const endOfLine = fragmentYaml.indexOf("\n", risk.range[1]);
      const insertAt = endOfLine < 0 ? fragmentYaml.length : endOfLine + 1;
      edits.push({ start: insertAt, end: insertAt, text: `${endOfLine < 0 ? "\n" : ""}  band_meaning: span\n` });
    } else if (filingBlockers(lintTask(task, draftSizingOptions({}, task)).violations, undefined, true).some((v) => v.check === "sizing" && task.risk !== "high")) {
      if (isScalar(risk) && risk.range) {
        edits.push({ start: risk.range[0], end: risk.range[1], text: "high" });
        if (isScalar(band) && band.range) {
          edits.push({ start: band.range[0], end: band.range[1], text: "span" });
        } else {
          const endOfLine = fragmentYaml.indexOf("\n", risk.range[1]);
          const insertAt = endOfLine < 0 ? fragmentYaml.length : endOfLine + 1;
          edits.push({ start: insertAt, end: insertAt, text: "  band_meaning: span\n" });
        }
      } else {
        const insertAt = node.range?.[1];
        if (insertAt === undefined) return { ok: false, reason: `draft-parse: ${task.id} has no writable YAML range` };
        edits.push({ start: insertAt, end: insertAt, text: "\n  risk: high\n  band_meaning: span\n" });
      }
    }
  }

  let repaired = fragmentYaml;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    repaired = repaired.slice(0, edit.start) + edit.text + repaired.slice(edit.end);
  }
  return { ok: true, fragmentYaml: repaired };
}

/** Compose {@link ratificationShardFiles} and WRITE them under `worktreePath`. THROWS on a refusal rather than
 *  returning a partial result: a ratification that cannot name its own shard must write nothing and open no PR.
 *  EXTRACTED FROM THE GATEWAY so it is reachable by a test — an untestable write is what let the monolith append
 *  survive until the first ratification met the gate. */
export function writeRatificationShards(
  worktreePath: string,
  fragmentYaml: string,
  proposalId: string,
  fs: ShardWriteFs,
  joinPath: (...parts: string[]) => string,
  provenance?: RatificationProvenance,
  stampLine = "",
): string[] {
  const relinted = relintRatificationFragment(fragmentYaml, proposalId);
  if (!relinted.ok) throw new Error(`rmd approve: refusing to file ${proposalId} — ${relinted.reason}`);
  const carried = provenance ? carryRatificationRationale(relinted.fragmentYaml, provenance, stampLine) : relinted.fragmentYaml;
  const shards = ratificationShardFiles(carried);
  if (!shards.ok) throw new Error(`rmd approve: refusing to file ${proposalId} — ${shards.reason}`);
  fs.mkdirSync(joinPath(worktreePath, "plan", "tasks.d"), { recursive: true });
  for (const file of shards.files) fs.writeFileSync(joinPath(worktreePath, file.relPath), file.contents, "utf8");
  return shards.files.map((f) => f.relPath);
}

/** W1-T4700: `rmd approve` refused a materialized fragment that fails the draft linter WITH its stamp. */
export class RatificationDraftRefusedError extends RmdError {
  constructor(proposalId: string, violations: readonly string[]) {
    super("plan", 1, `rmd approve: refusing to file ${proposalId} — ${violations.join("; ")}`, { proposalId, violations });
    this.name = "RatificationDraftRefusedError";
  }
}

/** Throws {@link RatificationDraftRefusedError} unless the fragment, as {@link writeRatificationShards} would repair
 *  it, lints clean WITH its stamp. #7608 filed `repo: master-plan` shards with a `verify` object and no criteria. */
export function assertRatificationDraftFileable(
  fragmentYaml: string,
  proposalId: string,
  stampLine: string,
  knownRepos: ReadonlySet<string> | undefined,
  worktreePath = process.cwd(),
): void {
  const facts = checkoutRepoFacts(worktreePath);
  const relinted = relintRatificationFragment(fragmentYaml, proposalId, facts);
  const linted = lintDraftedFragment(relinted.ok ? relinted.fragmentYaml : fragmentYaml, proposalId, stampLine, knownRepos,
    facts.moduleExists, facts.readGrepProofFile,
    (path) => fs.statSync(resolvePath(worktreePath, path), { throwIfNoEntry: false })?.isDirectory() === true,
    facts.pathExistsAtBase, facts.baseTestTitles);
  const violations = linted.map((v) => `[${v.check}] ${v.message}`);
  if (!relinted.ok && violations.length === 0) violations.push(relinted.reason);
  if (violations.length > 0) throw new RatificationDraftRefusedError(proposalId, violations);
}

/** Check, then write the shards and the stamp. Returns exactly the paths changed: MASTER-PLAN.md only when the
 *  stamp replaced a bullet, which the PR body's Changed files once named regardless. */
export function fileRatificationDraft(
  worktreePath: string,
  payload: { fragmentYaml: string; proposalId: string; stampLine: string; proposal?: RatificationProvenance },
  fs: ShardWriteFs & { readFileSync: (path: string, enc: "utf8") => string },
  joinPath: (...parts: string[]) => string,
  knownRepos: ReadonlySet<string> | undefined = knownPlanRepos(worktreePath),
  factsRoot = worktreePath,
): string[] {
  assertRatificationDraftFileable(payload.fragmentYaml, payload.proposalId, payload.stampLine, knownRepos, factsRoot);
  const written = writeRatificationShards(worktreePath, payload.fragmentYaml, payload.proposalId, fs, joinPath, payload.proposal, payload.stampLine);
  const masterPlanPath = joinPath(worktreePath, "MASTER-PLAN.md");
  const before = fs.readFileSync(masterPlanPath, "utf8");
  const after = applyStampToMasterPlan(before, payload.proposalId, payload.stampLine);
  if (after === before) return written;
  fs.writeFileSync(masterPlanPath, after, "utf8");
  return [...written, "MASTER-PLAN.md"];
}

/** The ratify PR body: the stamp, then Changed files and criteria over `writtenPaths` — never over the draft. */
export function ratificationPrBody(
  stampLine: string,
  filedIds: readonly string[],
  writtenPaths: readonly string[],
  opts: Pick<PlanPrBodyOpts, "proofCwd" | "proofCheck" | "baseRef"> = {},
): string {
  const intro = [
    stampLine,
    "",
    "The operator's one-bit approve initiated this PR (MASTER-PLAN P25 ii, W1-T111). The",
    "gate still reviews (ci + remudero-review); nothing auto-merges without it.",
  ].join("\n");
  return buildPlanPrBody({ intro, criteria: filingAcceptanceCriteria([...filedIds], [...writtenPaths]), changedFiles: [...writtenPaths], ...opts });
}

/** W1-T4706: the batch lane files through the single lane's check. Every member's draft is checked before anything is
 *  minted or written; each materialized member then goes through {@link fileRatificationDraft}. Returns the union of
 *  paths written, MASTER-PLAN.md once and only when a stamp changed it. */
export function fileRatificationBatch(
  worktreePath: string,
  payloads: readonly RatificationPayload[],
  materialize: (payload: RatificationPayload) => RatificationPayload,
  fs: ShardWriteFs & { readFileSync: (path: string, enc: "utf8") => string },
  joinPath: (...parts: string[]) => string,
  knownRepos: ReadonlySet<string> | undefined = knownPlanRepos(worktreePath),
  factsRoot = worktreePath,
): { writtenPaths: string[]; filedIds: string[] } {
  for (const p of payloads) assertRatificationDraftFileable(p.fragmentYaml, p.proposalId, p.stampLine, knownRepos, factsRoot);
  const written = new Set<string>();
  const filedIds: string[] = [];
  for (const payload of payloads) {
    const filed = materialize(payload);
    for (const path of fileRatificationDraft(worktreePath, filed, fs, joinPath, knownRepos, factsRoot)) written.add(path);
    filedIds.push(...[...filed.fragmentYaml.matchAll(/^- id:\s*(\S+)/gm)].map((m) => m[1]));
  }
  return { writtenPaths: [...written], filedIds };
}

/** W1-T4706: a joined ratify PR's body over every proposal on its branch — the stamps the current body names plus the
 *  joining one, over the branch's written paths. #7608 kept its first approve's body: five shards under two. */
export function joinedRatificationPrBody(
  currentBody: string,
  stampLine: string,
  filedIds: readonly string[],
  writtenPaths: readonly string[],
  opts: Pick<PlanPrBodyOpts, "proofCwd" | "proofCheck" | "baseRef"> = {},
): string {
  const intro = currentBody.split(CHANGED_FILES_HEADING)[0];
  const stamps = [...intro.split("\n").map((l) => l.trim()).filter((l) => /^- \S+ .*\bRATIFIED\b.*->/.test(l)), stampLine.trim()];
  return ratificationPrBody([...new Set(stamps.filter(Boolean))].join("\n"), filedIds, writtenPaths, opts);
}

/** W1-T4338: write an approved skill draft's SKILL.md, verbatim, at its one path under `worktreePath`. Returns that
 *  repo-relative path. Refuses rather than guesses on a name {@link approvedSkillRelPath} rejects, and refuses to
 *  replace a skill already approved at that path — an approval adds a skill, it never silently rewrites one. */
export function writeApprovedSkillFile(
  worktreePath: string,
  skillFile: SkillFilePayload,
  fs: ShardWriteFs & { existsSync: (path: string) => boolean },
  joinPath: (...parts: string[]) => string,
): string {
  const relPath = approvedSkillRelPath(skillFile.name);
  if (!relPath) throw new Error(`rmd approve: refusing to write skill ${JSON.stringify(skillFile.name)} — not a single safe path segment`);
  if (fs.existsSync(joinPath(worktreePath, relPath))) {
    throw new Error(`rmd approve: refusing to overwrite the approved skill at ${relPath} — retire it first, or stage the draft under another name`);
  }
  fs.mkdirSync(joinPath(worktreePath, ".claude", "skills", skillFile.name), { recursive: true });
  fs.writeFileSync(joinPath(worktreePath, relPath), skillFile.markdown, "utf8");
  return relPath;
}

export function applyFragmentToPlanYaml(tasksYaml: string, fragmentYaml: string): string {
  const base = tasksYaml.replace(/\s*$/, "");
  return `${base}\n${fragmentYaml.trim()}\n`;
}

/** Splice a ratification stamp into MASTER-PLAN.md's proposal list: replace an existing `- <id> (…)` bullet in place
 *  when there is one, otherwise leave the file UNCHANGED (W1-T4350). Appending at EOF made every bulletless
 *  proposal's stamp land on the SAME line, so any two open APPROVE PRs collided there and each merge dirtied the
 *  rest — 15 of 32 open PRs, measured 2026-09-23. `isRatifiedInLedger` (the ratify.approved row) is the record of
 *  "already ratified"; nothing reads the appended stamp back, and the stamp line still ships in the commit body. */
export function applyStampToMasterPlan(masterPlanMd: string, proposalId: string, stampLine: string): string {
  const bulletRe = new RegExp(`^- ${proposalId} \\(.*$`, "m");
  if (bulletRe.test(masterPlanMd)) {
    return masterPlanMd.replace(bulletRe, stampLine);
  }
  return masterPlanMd;
}

// ── W1-T2471: RATIFY A BATCH — one branch, one commit, one MASTER-PLAN block, one PR ───────
//
// `approveProposal` ships ONE proposal per branch, commit, PR and review spawn, and PARALLEL single-approves cannot
// fix that: `applyStampToMasterPlan` appended at EOF, so N branches off one base conflicted pairwise on merge
// (measured). Folding N stamps SEQUENTIALLY through ONE accumulator leaves only one branch to conflict on, over an
// EXPLICIT, ORDERED set the caller names. (W1-T4350 has since stopped the EOF append itself; the fold remains for
// the bullet-replace case and for one-commit, one-PR batching.)

/** One batch member that did NOT reach `accepted`, carrying its OWN reason — the ordinary {@link refusalReason}, or a
 *  duplicate refusal against an earlier-accepted member of this batch. */
export interface BatchSkip {
  proposalId: string;
  state: InboxState;
  reason: string;
  /** Present iff skipped for duplicating an already-filed task (the caller-supplied origin/main corpus) OR an
   *  earlier-accepted member of this same batch. */
  duplicateOf?: string;
  /** The drafted shard path that would have been written, present alongside `duplicateOf` — same {@link
   *  DraftedDuplicate} fields {@link approveProposal}'s own duplicate-refusal ledger line carries. */
  draftedPath?: string;
  score?: number;
}

/** The pure plan a batch of classifications reduces to — no fs/git/network. */
export type RatifyBatchPlan =
  | {
      ok: true;
      /** Ready, non-duplicate members, in the order they were classified — what the gateway files, one {@link
       *  RatificationPayload} per accepted proposal. */
      accepted: RatificationPayload[];
      /** Every member that did NOT make `accepted`, each naming its own reason (Q4: an unready member neither blocks
       *  nor drags in the rest of the batch). */
      skipped: BatchSkip[];
      /** Every accepted member's shard files in accepted order — exactly what {@link ratificationShardFiles} produces
       *  for each alone, since the writer holds no state. */
      shardFiles: RatificationShardFile[];
      /** `masterPlanMd` with every stamp folded in, IN ORDER, through ONE accumulator — the whole reason a batch
       *  cannot hit the EOF-append conflict that sinks N parallel branches. */
      masterPlanMd: string;
    }
  | {
      ok: false;
      /** A BATCH-LEVEL refusal — nothing is filed for ANY member, because two members' drafts collide on one shard
       *  path. Partial filing would silently clobber whichever wrote second. */
      refusal: string;
      skipped: BatchSkip[];
    };

/** Reduce already-computed {@link InboxClassification}s into a {@link RatifyBatchPlan} — PURE, over the EXPLICIT,
 *  ORDERED set the caller named, which this never expands or reorders. WITHIN-BATCH DUPLICATES:
 *  `opts.duplicateCorpus` GROWS by each accepted member's own drafted slugs before the next is checked; an empty
 *  corpus still fails open. */
export function planRatificationBatch(
  classifications: readonly InboxClassification[],
  masterPlanMd: string,
  opts: { duplicateCorpus?: readonly DuplicateCorpusEntry[] } = {},
): RatifyBatchPlan {
  const skipped: BatchSkip[] = [];
  const accepted: RatificationPayload[] = [];
  let corpus: readonly DuplicateCorpusEntry[] = opts.duplicateCorpus ?? [];

  for (const c of classifications) {
    if (c.state !== "ready" || !c.draft) {
      skipped.push({ proposalId: c.proposalId, state: c.state, reason: refusalReason(c) });
      continue;
    }
    const dup = draftedDuplicate(c.draft.fragmentYaml, corpus);
    if (dup) {
      skipped.push({
        proposalId: c.proposalId,
        state: c.state,
        reason: draftedDuplicateRefusal(c.proposalId, dup),
        duplicateOf: dup.duplicateOf,
        draftedPath: dup.draftedPath,
        score: dup.score,
      });
      continue;
    }
    accepted.push({
      proposalId: c.proposalId,
      fragmentYaml: c.proposal ? carryRatificationRationale(c.draft.fragmentYaml, c.proposal, c.draft.stampLine) : c.draft.fragmentYaml,
      stampLine: c.draft.stampLine,
    });
    // Q5: fold this NOW-accepted member's own drafted shard slugs into the corpus BEFORE the next member is checked —
    // dedupping against main UNION accepted-so-far, additive only.
    corpus = [...corpus, ...draftedShardSlugs(c.draft.fragmentYaml)];
  }

  // Two accepted members declaring the SAME task id would write the SAME shard path. Checked over every accepted
  // payload BEFORE any shard is folded in, refusing the WHOLE batch, not half of it.
  const shardFiles: RatificationShardFile[] = [];
  const ownerOf = new Map<string, string>(); // relPath -> the FIRST proposalId to claim it
  for (const payload of accepted) {
    const shards = ratificationShardFiles(payload.fragmentYaml);
    if (!shards.ok) {
      return { ok: false, refusal: `ratify-batch: refusing to file ${payload.proposalId} — ${shards.reason}`, skipped };
    }
    for (const file of shards.files) {
      const owner = ownerOf.get(file.relPath);
      if (owner && owner !== payload.proposalId) {
        return {
          ok: false,
          refusal:
            `ratify-batch: refusing the WHOLE batch — ${owner} and ${payload.proposalId} both drafted a task ` +
            `that would file ${file.relPath}; NEITHER is written. Reframe one of them so its draft names a ` +
            `distinct task id, then re-run the batch.`,
          skipped,
        };
      }
      ownerOf.set(file.relPath, payload.proposalId);
    }
    shardFiles.push(...shards.files);
  }

  const foldedMasterPlanMd = accepted.reduce((md, p) => applyStampToMasterPlan(md, p.proposalId, p.stampLine), masterPlanMd);
  return { ok: true, accepted, skipped, shardFiles, masterPlanMd: foldedMasterPlanMd };
}

/** Git and GitHub side effects {@link approveBatch} drives — ONE branch, commit and PR for the WHOLE accepted set,
 *  called exactly once each however many members the batch accepts. */
export interface RatifyBatchGateway {
  /** File every accepted payload's shards plus the folded MASTER-PLAN.md text, in ONE branch, commit and push.
   *  Returns the branch name actually pushed. */
  createRatificationBranch(payloads: RatificationPayload[]): string;
  /** Open the plan PR for the pushed branch, naming every accepted proposal id. Returns its URL. */
  openPlanPr(branch: string, proposalIds: string[]): string;
}

export type BatchApproveResult =
  | {
      ok: true;
      branch: string;
      prUrl: string;
      prNumber?: number;
      accepted: RatificationPayload[];
      skipped: BatchSkip[];
      shardFiles: RatificationShardFile[];
      masterPlanMd: string;
    }
  | { ok: false; refusal: string; skipped: BatchSkip[] };

/**
 * `rmd approve <P##> <P##> ...` — the N-proposal counterpart of {@link approveProposal}. Every member is classified
 * INDIVIDUALLY by the caller and an unready one is SKIPPED with its own reason, never aborting the batch — except the
 * one batch-level precondition: two accepted members colliding on one shard path, which refuses the WHOLE batch
 * before either gateway call. ONE gateway call each for the WHOLE set, and one ledger line per member, so a reader
 * sees the same one-line-per-proposal receipt either way. A batch of exactly ONE READY classification produces output
 * BYTE-IDENTICAL to {@link approveProposal}'s — test/ratify-batch.test.ts pins it. Both gateway
 * paths use {@link fileRatificationDraft} after id materialization.
 */
export function approveBatch(
  classifications: readonly InboxClassification[],
  masterPlanMd: string,
  gateway: RatifyBatchGateway,
  deps: RatifyLedgerDeps,
): BatchApproveResult {
  const plan = planRatificationBatch(classifications, masterPlanMd, { duplicateCorpus: deps.duplicateCorpus });

  for (const s of plan.skipped) {
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId,
      task_id: s.proposalId,
      step: "ratify.approve_refused",
      state: s.state,
      reason: s.reason,
      ...(s.duplicateOf ? { duplicate_of: s.duplicateOf, drafted_path: s.draftedPath, score: s.score } : {}),
    });
  }

  if (!plan.ok) return { ok: false, refusal: plan.refusal, skipped: plan.skipped };
  if (plan.accepted.length === 0) {
    return { ok: false, refusal: "ratify-batch: no member of this batch is READY — nothing to ratify", skipped: plan.skipped };
  }

  const branch = gateway.createRatificationBranch(plan.accepted);
  const prUrl = gateway.openPlanPr(branch, plan.accepted.map((p) => p.proposalId));
  const prNumber = prNumberFromUrl(prUrl);

  for (const p of plan.accepted) {
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId,
      task_id: p.proposalId,
      step: "ratify.approved",
      pr_url: prUrl,
      pr_number: prNumber,
      branch,
    });
  }

  return { ok: true, branch, prUrl, prNumber, accepted: plan.accepted, skipped: plan.skipped, shardFiles: plan.shardFiles, masterPlanMd: plan.masterPlanMd };
}

/** The harness-authored commit message for a BATCH ratification branch — same discipline as {@link
 *  approveCommitMessage}. The subject omits the id list, which unbounded N would overflow. */
export function approveBatchCommitMessage(payloads: readonly RatificationPayload[]): string {
  return buildPlanPrCommitMessage({
    scope: "plan",
    subject: `ratify ${payloads.length} proposals via rmd approve`,
    extraBody: [
      ...payloads.map((p) => p.stampLine),
      "",
      `The operator's one-bit approve initiated this PR (MASTER-PLAN P25 ii, W1-T111) for a BATCH of ` +
        `${payloads.length} explicitly-named proposals (${payloads.map((p) => p.proposalId).join(", ")}), ` +
        "carrying each pre-drafted, lint-clean fragment + its RATIFIED stamp verbatim, folded into ONE " +
        "branch/commit/PR (W1-T2471). The gate still reviews (ci + remudero-review); nothing auto-merges " +
        "without it.",
    ].join("\n"),
  });
}

// ── Draft placeholder ids -> concrete ids AT APPROVE TIME (lib/task-id.ts is the derivation) ──
// {@link inboxDraftPrompt} hands the worker NO real id, only `NEW-…` placeholders; {@link materializeDraftTaskIds}
// mints and RESERVES the real ids and rewrites every placeholder before anything is written.

/** A drafted placeholder, never `W1-T`-shaped: the WHOLE `NEW-<letters/digits>` token, case-sensitive (NEW-1 ≠ NEW-1A ≠
 *  NEW-1a). Reading NEW-1 out of NEW-1A minted nothing for it and leaked two unminted ids (#11378, W1-T9292). */
const DRAFT_PLACEHOLDER_TOKEN = "NEW-[A-Za-z0-9]+";
const DRAFT_PLACEHOLDER_DECL_RE = new RegExp(`^\\s*(?:-\\s*)?id:\\s*["']?(${DRAFT_PLACEHOLDER_TOKEN})(?![A-Za-z0-9])`, "gm");
export const DRAFT_PLACEHOLDER_IN_TEXT_RE = new RegExp(`\\b${DRAFT_PLACEHOLDER_TOKEN}(?![A-Za-z0-9])`);
const placeholderTokensIn = (text: string): string[] =>
  [...text.matchAll(new RegExp(DRAFT_PLACEHOLDER_IN_TEXT_RE.source, "g"))].map((m) => m[0]);

/** A fragment's placeholder ids in first-DECLARATION order (the `- id:` key, never a stray `depends_on`). Empty means
 *  nothing to materialize, never an error. */
export function draftPlaceholderIds(fragmentYaml: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of fragmentYaml.matchAll(DRAFT_PLACEHOLDER_DECL_RE)) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      out.push(m[1]);
    }
  }
  return out;
}

/** Replace every mapped placeholder — a declaration or a reference — with its real id. WHOLE TOKENS ONLY: `NEW-1`
 *  never eats into `NEW-10`, `NEW-1A` or `NEW-1a`, since a placeholder is never followed by a letter or digit. */
export function substitutePlaceholderIds(text: string, mapping: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [placeholder, real] of mapping) {
    out = out.replace(new RegExp(`\\b${placeholder}(?![A-Za-z0-9])`, "g"), real);
  }
  return out;
}

/** W1-T9292: what would land unminted — a declared id neither minted nor `pending`, an undeclared placeholder in a
 *  depends_on or the stamp. Run before minting (a refusal reserves nothing) and again after substitution. */
function unmintedDraftResidue(fragmentYaml: string, stampLine: string, pending: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  let records: unknown;
  try {
    records = parseYaml(fragmentYaml);
  } catch (e) {
    // Unparseable: what it declares cannot be known, so it is refused, never read as an empty fragment.
    return [`the fragment does not parse as YAML (${String((e as Error)?.message ?? e).split("\n")[0]})`];
  }
  if (records !== null && records !== undefined && !Array.isArray(records)) return ["the fragment is not a YAML list of tasks"];
  for (const r of (records as unknown[] | null) ?? []) {
    const { id, depends_on: deps } = (r !== null && typeof r === "object" ? r : {}) as { id?: unknown; depends_on?: unknown };
    const declared = String(id ?? "");
    if (!MINTED_TASK_ID_RE.test(declared) && !pending.has(declared)) out.add(`id ${JSON.stringify(declared)}`);
    for (const dep of Array.isArray(deps) ? deps : deps === undefined || deps === null ? [] : [deps]) {
      for (const ref of placeholderTokensIn(String(dep))) if (!pending.has(ref)) out.add(`depends_on ${ref}`);
    }
  }
  for (const token of placeholderTokensIn(stampLine)) if (!pending.has(token)) out.add(`stamp ${token}`);
  return [...out];
}

/** What {@link materializeDraftTaskIds} needs FROM its caller, I/O-injected so its decision logic stays pure — the
 *  same mint/reserve split `rmd triage` and `rmd plan` already wire in. */
export interface DraftTaskIdMintDeps {
  /** The shared mint (lib/task-id.ts's derivation, or run-task.ts's history-layered wrapper) — called ONCE, after the
   *  placeholder count is known, before anything is reserved. */
  mint(): { n: number; degraded: { source: string; reason: string }[] };
  /** Reserve `count` ids at or above `startId` as a block; THROWS on a non-contention failure, such as an unwritable
   *  state dir. `taskIds` are the ids as reserved: a product repository's carry its own prefix (W1-T18017). Without it
   *  they are W1 ids. */
  reserveBlock(startId: number, count: number): { ids: number[]; taskIds?: string[] };
}

export type DraftTaskIdMaterialization =
  | { ok: true; fragmentYaml: string; stampLine: string; ids: string[] }
  | { ok: false; reason: string };

function undeclaredInvariantRefusals(fragmentYaml: string, proposalId: string): { ok: true } | { ok: false; reason: string } {
  const out: string[] = [];
  try {
    for (const task of parseTasksFromYaml(queueDraftedBlockedTasks(fragmentYaml), `approve ${proposalId}`)) {
      const design = task.design ?? "";
      if (new RegExp(INVARIANT_DECL_RE.source, "m").test(design) || new RegExp(NO_INVARIANTS_RE.source, "m").test(design)) continue;
      for (const v of invariantSlugViolations(task, { requireDesignInvariantDeclaration: true })) out.push(`[${v.check}] ${v.message}`);
    }
  } catch (error) {
    return { ok: false, reason: `draft-parse: ${String((error as Error)?.message ?? error)}` };
  }
  return out.length > 0 ? { ok: false, reason: out.join("; ") } : { ok: true };
}

/** Materialize `NEW-…` placeholders into concrete, RESERVED ids. DEGRADE HONESTLY, NEVER GUESS: a degraded
 *  mint, a reservation failing for anything but contention, or an id that would land unminted (W1-T9292, #11402)
 *  REFUSES, and the caller must treat `{ ok: false }` as "write nothing, open no PR" (it releases what was reserved). */
export function materializeDraftTaskIds(
  payload: { fragmentYaml: string; stampLine: string },
  deps: DraftTaskIdMintDeps,
): DraftTaskIdMaterialization {
  const placeholders = draftPlaceholderIds(payload.fragmentYaml);
  const unminted = unmintedDraftResidue(payload.fragmentYaml, payload.stampLine, new Set(placeholders));
  if (unminted.length > 0) {
    return { ok: false, reason: `the draft would land an unminted task id — refusing: ${unminted.join("; ")}` };
  }
  if (placeholders.length === 0) {
    return { ok: true, fragmentYaml: payload.fragmentYaml, stampLine: payload.stampLine, ids: [] };
  }
  const undeclared = undeclaredInvariantRefusals(payload.fragmentYaml, "materialize");
  if (!undeclared.ok) {
    return { ok: false, reason: `the draft fails the filing lint — refusing before any id is reserved: ${undeclared.reason}` };
  }

  const mint = deps.mint();
  if (mint.degraded.length > 0) {
    const sources = mint.degraded.map((d) => `${d.source} (${d.reason})`).join("; ");
    return { ok: false, reason: `task-id mint degraded — refusing rather than risk a collision: ${sources}` };
  }

  let block: { ids: number[]; taskIds?: string[] };
  try {
    block = deps.reserveBlock(mint.n, placeholders.length);
  } catch (e) {
    return { ok: false, reason: `task-id reservation failed: ${String((e as Error)?.message ?? e)}` };
  }

  const mapping = new Map<string, string>(placeholders.map((placeholder, i) => [placeholder, block.taskIds?.[i] ?? `W1-T${block.ids[i]}`]));
  const fragmentYaml = substitutePlaceholderIds(payload.fragmentYaml, mapping);
  const stampLine = substitutePlaceholderIds(payload.stampLine, mapping);
  const residue = unmintedDraftResidue(fragmentYaml, stampLine, new Set());
  if (residue.length > 0) {
    return { ok: false, reason: `an unminted task id survived materialization — refusing: ${residue.join("; ")}` };
  }
  return { ok: true, fragmentYaml, stampLine, ids: [...mapping.values()] };
}

// ── rmd reframe — feedback redrafts through the ledger (MASTER-PLAN P25 iii, W1-T111) ────

export interface ReframeResult {
  /** The proposal with `feedback` appended (verbatim) to its reframe history. */
  proposal: Proposal;
  /** The draft cache with this proposal's cached draft INVALIDATED (removed). */
  drafts: DraftCache;
}

/** Parse an `rmd reframe --supersedes <expr>` expression (W1-T194) against the CURRENT `reframeHistory.length`, in
 *  the 1-indexed numbering {@link inboxDraftPrompt} renders. Accepts numbers, inclusive ranges and `"ALL"`; returns
 *  `null` for anything not definite and in range, because retraction must be EXPLICIT, never inferred from recency. */
export function parseSupersedesExpr(expr: string, historyLength: number): number[] | null {
  if (historyLength <= 0) return null;
  const trimmed = expr.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.toUpperCase() === "ALL") {
    return Array.from({ length: historyLength }, (_, i) => i + 1);
  }
  const rounds = new Set<number>();
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    const rangeMatch = /^(\d+)-(\d+)$/.exec(token);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < 1 || end < start || end > historyLength) return null;
      for (let n = start; n <= end; n++) rounds.add(n);
      continue;
    }
    if (!/^\d+$/.test(token)) return null;
    const n = Number(token);
    if (n < 1 || n > historyLength) return null;
    rounds.add(n);
  }
  if (rounds.size === 0) return null;
  return [...rounds].sort((a, b) => a - b);
}

/** `rmd reframe <P##> --feedback "<text>" [--supersedes <rounds>]` — the objection is captured VERBATIM and ledgered
 *  as `ratify.reframed`, the cached draft is invalidated so the next pass re-drafts, and the feedback joins
 *  `reframeHistory`. Opens NO PR and is valid for ANY state — the "one bit OR feedback" choice P25 promises.
 *  `supersedes` marks EXISTING rounds `retracted` in place: their text and ledger lines survive, but the prompt stops
 *  emitting them. */
export function reframeProposal(
  proposal: Proposal,
  feedback: string,
  drafts: DraftCache,
  deps: RatifyLedgerDeps,
  supersedes?: number[],
): ReframeResult {
  const priorHistory = proposal.reframeHistory ?? [];
  const input = deps.causalScope ? deps.input ?? captureInboxInput(deps.causalScope, proposal.id, feedback, deps.inputId) : undefined;
  if (deps.input && (!deps.causalScope || !verifiedInboxInput(deps.input, deps.causalScope, proposal.id, feedback))) {
    throw new Error("reframe input is foreign or does not match the captured verbatim feedback");
  }
  const previous = input ? priorHistory.filter(round => round.input?.id === input.id) : [];
  if (previous.length) {
    if (previous.length !== 1 || !verifiedInboxInput(previous[0]!.input, deps.causalScope!, proposal.id, feedback) ||
      JSON.stringify(previous[0]!.supersedes ?? []) !== JSON.stringify([...(supersedes ?? [])].sort((a, b) => a - b))) {
      throw new Error("reframe input identity is ambiguous or was reused for different feedback");
    }
    return { proposal, drafts }; // An exact replay is not a new capture or a second invalidation.
  }
  const retractSet = new Set(supersedes ?? []);
  const updatedHistory: ReframeRecord[] =
    retractSet.size === 0 ? priorHistory : priorHistory.map((r, i) => (retractSet.has(i + 1) ? { ...r, retracted: true } : r));
  const reframedProposal: Proposal = {
    ...proposal,
    reframeHistory: [...updatedHistory, { feedback, ...(input ? { input, ...(supersedes?.length ? { supersedes: [...supersedes].sort((a, b) => a - b) } : {}) } : {}) }],
  };
  const row = {
    ts: systemClock.iso(),
    run_id: deps.runId,
    task_id: proposal.id,
    step: "ratify.reframed",
    feedback,
    ...(input ? { input, repository: input.repository } : {}),
    ...(supersedes && supersedes.length > 0 ? { supersedes } : {}),
  };
  appendLedger(deps.ledgerPath, row);
  if (deps.threadStorePath) recordRowThreadEvents(row, [reframedProposal], { threadStorePath: deps.threadStorePath }, deps.log);
  return { proposal: reframedProposal, drafts: invalidateDraft(drafts, proposal.id) };
}

// ── Approve/reframe telemetry — the retro's fatigue signal (MASTER-PLAN P25 iv, W1-T111) ─
//
// The failure mode is the rubber-stamp queue: a sustained approval rate near 100% means the bit has become ceremony
// [research: hitl-approval-fatigue-2026]. Reduced the way retro.ts's own gather is, and rendered as a section the
// harness appends.

export interface RatifyTelemetry {
  approved: number;
  reframed: number;
  /** approved / (approved + reframed); 0 when there is no ratify activity yet. */
  rate: number;
}

/** Reduce parsed ledger records into the approve/reframe counts + rate. */
export function ratifyTelemetry(records: { step?: unknown }[]): RatifyTelemetry {
  const approved = records.filter((r) => r.step === "ratify.approved").length;
  const reframed = records.filter((r) => r.step === "ratify.reframed").length;
  const total = approved + reframed;
  return { approved, reframed, rate: total === 0 ? 0 : approved / total };
}

/** Render {@link ratifyTelemetry}'s result as a retro-report section. */
export function renderRatifyTelemetry(t: RatifyTelemetry): string {
  const pct = Math.round(t.rate * 100);
  const activity = t.approved + t.reframed === 0 ? " (no ratify activity yet)" : "";
  return [
    "## Ratification telemetry (rmd approve/reframe — MASTER-PLAN P25 ii-iv, W1-T111)",
    `Approved: ${t.approved} · Reframed: ${t.reframed} · Approval rate: ${pct}%${activity}`,
  ].join("\n");
}

export function missingAskTasks(plan: Plan, proposals: readonly Proposal[]): Set<string> {
  const named = new Set<string>();
  for (const proposal of proposals) {
    const id = deriveTaskReferent(proposal.id) ?? mechanicalAskPurpose(proposal)?.taskId;
    if (id !== undefined && !plan.byId.has(id)) named.add(id);
  }
  return named;
}

export function askTaskPlan(plan: Plan, proposals: readonly Proposal[], readCombined: () => Plan | undefined): Plan {
  const named = missingAskTasks(plan, proposals);
  if (named.size === 0) return plan;
  const combined = readCombined();
  const tasks = combined && combined !== plan ? [...named].sort().flatMap(id => combined.byId.get(id) ?? []) : [];
  if (tasks.length === 0) return plan;
  const ids = [...new Set(tasks.map(task => task.id))].sort().join("\0");
  let byCombined = askTaskPlanMemo.get(plan);
  if (!byCombined) askTaskPlanMemo.set(plan, byCombined = new WeakMap());
  let byIds = byCombined.get(combined!);
  if (!byIds) byCombined.set(combined!, byIds = new Map());
  const cached = byIds.get(ids);
  if (cached) return cached;
  const composed = { tasks: [...plan.tasks, ...tasks], byId: new Map([...plan.byId, ...tasks.map(task => [task.id, task] as const)]) };
  byIds.set(ids, composed);
  return composed;
}

const askTaskPlanMemo = new WeakMap<Plan, WeakMap<Plan, Map<string, Plan>>>(); // FragmentMemo keys drafts by Plan identity
