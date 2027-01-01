import { INBOX_VERBS, validatedInboxAction, type InboxVerbActions, type InboxVerbActor, type InboxVerbName, type InboxVerbRespond } from "./inbox-verdict-command.js";
import { expiredSnoozeDetail, INBOX_TERMINAL_VERDICT_HEADER } from "./inbox-cli-serve.js";
import { withSettledDraftFailure } from "./inbox-draft-settled.js";
import { readInboxGardenerStore, inboxGardenerPath, inboxRetirementFor, inboxOperatorIntent } from "./inbox-retirement.js";
/** Control-panel plan→task→PR routes (MASTER-PLAN §7B, api-client §7A).
 * Reuse feedback/trace/drain; only the daemon writes durably. `replyTo` files fresh feedback;
 * re-prioritization has no schema support. History: docs/forensics/panel-graph.md. */

import { readPage, readPageRequest, readSnapshotCursor, snapshotCursor, type ReadPageRequest } from "./read-page.js";
import { adoptionFindingGone, adoptionLatestPath, readAdoptionLatest, planTaskLanded } from "./measurement-cadence.js";
import { createHash, randomUUID } from "node:crypto";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { inboxBoardReferents } from "./inbox-board-referents.js";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { bundledWorkerUrl } from "./child-entry-argv.js";
import type { PreparedMainEntry } from "./child-entry-store.js";
import { COPIED_GH_TOKEN_ENV } from "./cli-token-renewal.js";
import { threadName } from "./thread-names.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  loadPlan,
  loadPlanAtRef,
  loadPlanKeepingUnseenDependencies,
  parseTasksFromYaml,
  PlanError,
  unmetDependencies,
  type MergedResolver,
  type Plan,
  type Task,
} from "./plan.js";
import { loadPlanIndex, type PlanIndex, type PlanIndexEntry } from "./plan-index.js";
import { threadPlanPin, threadStrictPlan } from "./thread-plan.js";
import { readBoardCatalogs, serveBoardCatalogs, type BoardCatalogContext, type PlanSourceOutcome } from "./serve-plan-reload.js";
import { resolveRepoLayout } from "./repo-layout.js";
import {
  buildLedgerIndex,
  projectPlan,
  readLedgerLines,
  createLedgerLinesReader,
  readMergeCreditedTaskIds,
  readMergeCreditedTaskIdsAsync,
  SERVE_KEEPS_CREDITS_IN_MEMORY,
  taskIdFromRunBranch,
  isDispatchBreakerTripped,
  dispatchesWithoutNewOwnedPr,
  DEFAULT_MAX_TASK_DISPATCHES,
  STATUS_BOARD_MIN_ROTATIONS,
  STATUS_BOARD_WINDOW_MS,
  type GhFailureReason,
  type GitHub,
  type LedgerLines,
  type PrRef,
  type StatusProjection,
} from "./status.js";
import { buildDrainPreview, dispatchOrder, runnableCandidateIds, taskTargetsRepo, workflowPaths, type DrainOpts, type DispatchFilterReason, type MergedSet } from "./drain.js";
import {
  captureFeedback,
  expandFeedbackDraft,
  FEEDBACK_STATUSES,
  feedbackEntryPath,
  feedbackEntryRepoPath,
  findFeedbackBySubmissionKey,
  listFeedback,
  readFeedbackEntry,
  recentFeedbackFewShot,
  qualifyCanonicalGrillContinuation,
  setFeedbackStatus,
  stageFeedbackCapture,
  stageFeedbackStatus,
  validateFeedbackExpansion,
  validateDecisionSummary,
  type FeedbackEntry,
  type FeedbackExpanderDeps,
  type FeedbackExpansion,
  type FeedbackOrigin,
  type CanonicalGrillContinuation,
} from "./feedback.js";
import {
  queueFeedbackRecord,
  landFeedbackStatusContent,
  overlayQueuedFeedback,
  overlayQueuedFeedbackEntries,
  queuedFeedbackLandings,
  readQueuedFeedbackRecords,
  type LandFeedbackOpts,
  type QueuedFeedbackRecord,
} from "./feedback-landing.js";
import {
  feedbackDischargeStateForTasks,
  feedbackOriginTag,
  renderTraceChain,
  traceForward,
  traceReverse,
  type TraceChain,
  type TraceGithub,
} from "./trace.js";
import { computeFeedbackProjectionSync, indexedDischargeGithub, taskOriginsOf, type FeedbackProjectionInput, type FeedbackProjectionOutcome } from "./console-projection-worker.js";
import type { Route } from "./service.js";
import { appendPanelLedger, bearerTokenId, isRecord, jsonAction, RFC3339_UTC, sendJson } from "./panel-actions.js";
import { appendDailyCostCeilingOverrideAudit } from "./ledger.js";
import {
  clearDailyCostCeilingOverride,
  loadDefaultPolicy,
  PolicyError,
  resolveDailyCostCeiling,
  writeDailyCostCeilingOverride,
  type Policy,
} from "./policy.js";
import { buildActionResultsRoute } from "./action-results.js";
import { createLedgerRotationMemo, incrementalLedgerDigestVersion, readLedgerUnionRecordsMemoized, readLedgerUnionRecordsSync, rotationStampIso, type LedgerRotationMemo, type LedgerRotationMemoPass } from "./ledger-union.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { inboxFirstSeenPath, readInboxFirstSeen, withSkillDraftVerdictLock } from "./skill-workshop.js";
import { InflightLockError, withInflightLock } from "./inflight-lock.js";
import { classificationSnapshotPath, fleetLaneDecisions, fleetLaneStorePath, persistedInboxPath, readClassificationSnapshot, readFleetLaneStore, readPersistedInbox, validInboxSnapshot, type ClassificationEvidence, type DecisionStore, type FleetLaneDecision, type InboxAttentionEvidence, type InboxSourceIdentity, type PersistedInbox, type PersistedInboxContent } from "./fleet-lane.js";
import { classifiedInboxOwner, hasUnansweredInboxQuestion, inboxSender, isAgeOnlyInboxInformation, latestInstant, type InboxSender } from "./inbox-owner.js";
import { writeAtomic } from "./fs-race-safe.js";
import { inboxVerdictReceiptsPath, mergeVerdictReceipts, proposalVerdictsWithReceipts, readVerdictReceipts, verdictReceiptOf, PROPOSAL_VERDICT_RECEIPT_STEPS, type VerdictReceipt } from "./inbox-verdict-receipts.js";
import { judgementFamily } from "./machine-filing-judge.js";
import { currentVerifyHumanRulings, currentDeclineState, declineLapse, observedStateOfProposalSummary } from "./verify-human-judge.js";
import { foldedTwinAsks, projectProposalHumanGates } from "./ask-classification.js";
import { plainInboxMessage, plainStorePath, plainWithApproval, readPlainStore, servePlainOptions, type ApprovalProgress, type InboxOptionLane, type PlainInboxMessage, type PlainStore, type ServedPlainInboxMessage } from "./inbox-plain.js";
import { operatorThreadItemsOf, type ThreadListInbox } from "./inbox-thread-items.js";
import { approvalJobInFlight, queueApprovalJob, readApprovalProgress, type ApprovalJobQueued } from "./approval-jobs.js";
import { narrowQualification, readRecommendationSource, readRecommendationStore, recommendationFor, recommendationStorePath, type RecommendationQualification, type RecommendationStore, type ServedRecommendation } from "./inbox-recommendation.js";
import { INBOX_STALE_AFTER_MS } from "./nav-badge-view.js";
import {
  listThreadViews,
  buildAttentionCensus,
  markThreadRead,
  readMarksPath,
  readReadMarks,
  threadDetailView,
  type InboxThreadItem,
  type ThreadSummaryView,
} from "./inbox-responder.js";
import {
  createInboxThreadListView, readInboxThreadListView, warmInboxThreadListView, pageInboxThreads,
  type ThreadListClassification, type ThreadListRefreshSettled, type ThreadListSources,
} from "./inbox-thread-list-view.js";
import { appendThreadReplyOnce, captureInboxInput, verifiedInboxInput, inboxThreadId, inboxThreadIdentity, proposalIdOfThread, readAllThreads, readThread, type InboxCausalScope, type InboxInputReference } from "./inbox-thread.js";
import {
  beginFragmentPass,
  cachedAnchorGrep,
  classifyProposal,
  needsDraftBeforeApprove,
  createAnchorGrepCache,
  gitAnchorChangedFiles,
  createFragmentMemo,
  gitGrepAnchorTrue,
  gitGrepAnchorTrueAsync,
  warmAnchorGrepCache,
  warmedAnchorGrep,
  readOriginMainSha,
  parseDraftCache,
  parseDraftInFlightCache,
  parseDraftAttemptCache,
  parseProposalRegistry,
  parseProposalRegistryResult,
  applyProposalVerdict,
  recordRowThreadEvents,
  type ProposalVerdictKind,
  refusalReason,
  type AnchorGrepCache,
  type DraftCache,
  type EvidenceAnchor,
  type FragmentMemo,
  type InboxClassification,
  type PredicateFailure,
  type Proposal,
  releasedHumanTaskIds,
  askTaskPlan,
  missingAskTasks,
} from "./inbox.js";
import { skillEvalInboxStatus } from "./skill-eval-gate.js";

export interface PanelGraphDeps {
  inboxSourceIdentity?: InboxSourceIdentity;
  inboxMayPersist?: () => boolean;
  inboxAuditScope?: { instance: string; repository: string };
  /** Repo root — where plan/feedback/ lives. */
  /** Computes the feedback inbox's entries and filed tasks off serve's thread (W1-T4454); absent, the route reads them inline. */
  projectFeedback?: (input: FeedbackProjectionInput) => Promise<FeedbackProjectionOutcome>;
  logProjection?: (step: string, extra: Record<string, unknown>) => void;
  root: string;
  /** `plan/tasks.yaml`'s authoritative path. Write routes load it fresh or at-ref; narrow
   *  path-based rendering helpers may also consult it independently. */
  planPath: string;
  ledgerPath: string;
  readPlanSnapshot?: () => Plan;
  readPlanSource?: () => PlanSourceOutcome | undefined;
  /** Fault seam for the reply's second durable write; production uses appendPanelLedger. */
  appendInboxReplyAudit?: typeof appendPanelLedger;
  /** Fault seam for the first durable write; a pre-write failure is not a delivered reply. */
  appendInboxReplyMessage?: typeof appendThreadReplyOnce;
  /** GitHub PR lookups the trace chain needs (lib/trace.ts's `TraceGithub`), injected for tests. */
  github: TraceGithub;
  /** The status-derivation gateway (status.ts's `GitHub`) — a different shape from `github`
   *  above; backs the drain-preview and plan-view merged-set derivation. */
  statusGithub: GitHub;
  /** W1-T14114: the ok ops catalog's combined plan, for board referents and asks' ops tasks. */
  inboxReferentPlan?: (plan: Plan) => Plan | undefined;
  /** Catalog read for task referents when the Inbox plan is unwired. */
  readInboxCatalog?: (readPublic: () => Plan | undefined) => Promise<BoardCatalogContext | undefined>;
  /** config.root holds inbox state (W1-T110); `root` holds the checkout. See serve.ts's
   * `fleetControlRoot` and docs/forensics/panel-graph.md for the split's history. */
  inboxRoot: string;
  /** W1-T8831: the instant archive and snooze are stamped and judged against; defaults to the system clock. */
  inboxClock?: Clock;
  /** The detached-CLI gateway (W1-T193) POST /v1/inbox/approve and /reframe hand off to; see
   *  {@link RatifyCliGateway}. */
  ratify: RatifyCliGateway;
  /** Best-effort decision git-land (W1-T191): omitted in tests, `{}` in production.
   * Missed-land/checkCliFreshness history: docs/forensics/panel-graph.md. */
  feedbackLand?: LandFeedbackOpts;
  /** The feedback-expansion rung POST /v1/feedback/preview calls (W1-T350). `undefined` makes
   *  the route resolve `{ expansion: null }` — the same fail-open degrade an outage produces. */
  expandFeedback?: FeedbackExpanderDeps["expand"];
  /** Injectable `Policy` for the daily-cost-ceiling routes (W1-T364), defaulting to
   *  `loadDefaultPolicy()` — the same seam `account-usage.ts` and run-task.ts already offer. */
  policy?: Policy;
  /** W1-T4261: the inbox classifier's I/O, injectable for a hermetic test; production passes none. A change
   *  stamp for one input file (size, mtime, inode), undefined when absent. */
  inboxStatFile?: (path: string) => string | undefined;
  /**
   * W1-T13692: build a changed persisted inbox (its parse, lanes and view pages) on a worker thread while reads keep
   * answering from the previous one. Serve's core panel deps and every instance's inbox deps set it; absent, every
   * read builds in place, as before.
   */
  inboxBuildOffLoop?: boolean;
  /** W1-T13692: the off-loop build, as a seam; defaults to {@link buildInboxInWorker}. */
  inboxBuild?: (input: InboxBuildInput) => Promise<InboxBuildOutcome>;
  /** W1-T4261: a directory's entry names (the plan's shard directory), undefined when absent. */
  inboxListDir?: (path: string) => string[] | undefined;
  /** W1-T4261: `origin/main`'s sha, undefined when unresolvable (which disables every reuse). */
  inboxMainSha?: (root: string) => string | undefined;
  /** W1-T4261: one evidence-anchor grep at `ref`; defaults to {@link gitGrepAnchorTrue}. */
  inboxGrepAnchor?: (root: string, ref: string, anchor: EvidenceAnchor) => boolean;
  /** W1-T5897: serve runs the slow lane that classifies; every inbox read answers from what it persisted, never a pass. */
  inboxFromSlowLane?: boolean;
}

// ── GET /v1/feedback — the inbox list ───────────────────────────────────────

/** GET /v1/feedback's reconciled entry. Optional `unverified`, discharge (W1-T1257) and landing
 * (W1-T5524) flags are read-time overlays, never persisted to feedback YAML. Only `landing`
 * changes `status`, projecting the queued record's status (W1-T5627). */
export type ReconciledFeedbackEntry = FeedbackEntry & {
  unverified?: true;
  discharged?: true;
  dischargeUndecidable?: true;
  landing?: "queued";
  landingUnknown?: true;
};

/** W1-T257: batched `statusGithub` projects merged proposal PRs from proposed to accepted;
 * other PR states preserve status, and `readFailed()` adds `unverified: true`. GETs never write;
 * {@link reconcileFeedbackEntries} persists. History: docs/forensics/panel-graph.md. */
export function projectReconciledFeedback(entries: readonly FeedbackEntry[], statusGithub: GitHub): ReconciledFeedbackEntry[] {
  return entries.map((entry): ReconciledFeedbackEntry => {
    if (entry.status !== "proposed" || !entry.proposal_pr) return entry;
    const pr = statusGithub.prByRef(entry.proposal_pr);
    if (pr && pr.state === "MERGED") return { ...entry, status: "accepted", proposal_pr: entry.proposal_pr, summary: entry.summary ?? null, answered_by: entry.answered_by ?? null };
    if (!pr && statusGithub.readFailed?.()) return { ...entry, unverified: true };
    return entry;
  });
}

/** Persist {@link projectReconciledFeedback}'s accepted entries only from serve's slow lane
 * (P4-T07, {@link acceptMergedFeedback}); GETs cannot race to land the flip. */
export function reconcileFeedbackEntries(
  root: string,
  entries: FeedbackEntry[],
  statusGithub: GitHub,
  // Land inside serve: leaving `root` dirty starved deploys (#966; docs/forensics/panel-graph.md).
  land?: LandFeedbackOpts,
): ReconciledFeedbackEntry[] {
  return projectReconciledFeedback(entries, statusGithub).map((projected, i) =>
    projected.status === "accepted" && entries[i]?.status === "proposed" ? setFeedbackStatus(root, projected.id, "accepted", land ? { land } : {}) : projected);
}

/** The slow lane's feedback unit's write: every proposed entry whose proposal PR merged, accepted and landed. Returns their ids. */
export function acceptMergedFeedback(root: string, statusGithub: GitHub, land: LandFeedbackOpts): string[] {
  const proposed = listFeedback(root, { status: "proposed" });
  return reconcileFeedbackEntries(root, proposed, statusGithub, land).filter((entry) => entry.status === "accepted").map((entry) => entry.id);
}


/** A hand-route marker proposes a reviewed lifecycle change; it never decides a live entry. */
export interface HandRouteFeedbackOutcome {
  id: string;
  outcome: "proposed" | "already_queued" | "refused" | "unknown";
  reason: string;
  evidence?: { pr: string; head: string; files: string[] };
}

/**
 * W1-T10625: canonical marker: a single physical line `Resolves feedback \`fb-…\``.
 * One repository-local new entry, one merged PR and its complete exact-head source evidence may
 * propose `accepted` through the existing landing queue. The checkout and GET projection stay
 * untouched until the ordinary review/merge path lands that proposal. Nothing here fetches.
 */
export function proposeHandRouteFeedback(
  root: string,
  github: GitHub,
  repository: string,
  land: LandFeedbackOpts & { stateRoot: string },
): HandRouteFeedbackOutcome[] {
  const entries = listFeedback(root, { status: "new" });
  if (entries.length === 0) return [];
  const unknown = (reason: string): HandRouteFeedbackOutcome[] => entries.map(entry => ({ id: entry.id, outcome: "unknown", reason }));
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return unknown("invalid_repository_identity");
  let merged: PrRef[] | null | undefined;
  try {
    merged = github.listMergedHeadBranches?.();
    if (github.readFailed?.()) return unknown("merged_snapshot_unavailable");
  } catch {
    const reason = "merged_snapshot_read_failed";
    return unknown(reason);
  }
  if (!merged) return unknown("merged_snapshot_unavailable");
  let queued: ReturnType<typeof readQueuedFeedbackRecords>;
  try {
    queued = readQueuedFeedbackRecords(land.stateRoot);
  } catch {
    const reason = "landing_queue_unreadable";
    return unknown(reason);
  }
  const marker = /^Resolves feedback `(?<id>fb-[0-9]{13}-[0-9a-f]{6})`[ \t]*\r?$/;
  const candidates = new Map<string, PrRef[]>();
  for (const pr of merged) {
    const lines = (pr.body ?? "").split("\n").filter(line => /^Resolves feedback\b/.test(line));
    const match = lines.length === 1 ? marker.exec(lines[0]!) : null;
    if (match?.groups?.id) candidates.set(match.groups.id, [...(candidates.get(match.groups.id) ?? []), pr]);
  }
  return entries.map((entry): HandRouteFeedbackOutcome => {
    const refuse = (reason: string): HandRouteFeedbackOutcome => ({ id: entry.id, outcome: "refused", reason });
    const uncertain = (reason: string): HandRouteFeedbackOutcome => ({ id: entry.id, outcome: "unknown", reason });
    const relPath = feedbackEntryRepoPath(entry.id);
    if (queued.has(relPath)) return { id: entry.id, outcome: "already_queued", reason: "pending_feedback_record_preserved" };
    const matches = candidates.get(entry.id) ?? [];
    if (matches.length !== 1) return refuse(matches.length ? "ambiguous_merged_pr_identity" : "explicit_marker_absent_or_malformed");
    const pr = matches[0]!;
    const identity = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]*)$/.exec(pr.url);
    if (!identity || identity[1] !== repository || !Number.isSafeInteger(Number(identity[2])) || Number(identity[2]) !== pr.number) return refuse("foreign_or_invalid_pr_identity");
    if (pr.state !== "MERGED") return refuse("pr_not_merged");
    if (!pr.headRefOid || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(pr.headRefOid)) return uncertain("merged_head_unavailable");
    let evidence: ReturnType<NonNullable<GitHub["changedFileEvidence"]>>;
    try {
      const current = github.prByRef(pr.url);
      if (!current || current.url !== pr.url || current.number !== pr.number || current.state !== "MERGED" || current.headRefOid !== pr.headRefOid || current.body !== pr.body) return uncertain("merged_snapshot_identity_changed");
      evidence = github.changedFileEvidence?.(pr.url) ?? { status: "unknown", reason: "qualified_cache_unavailable" };
    } catch {
      const reason = "source_evidence_read_failed";
      return uncertain(reason);
    }
    if (evidence.status !== "complete") return uncertain(evidence.reason);
    if (evidence.repository !== repository || evidence.prNumber !== pr.number || evidence.headRefOid !== pr.headRefOid || evidence.prState !== "MERGED" || evidence.complete !== true || evidence.source !== "github_rest_pull_files_paginated" || evidence.freshness !== "immutable_merged_head" || !Number.isFinite(evidence.observedAt)) return uncertain("source_evidence_binding_mismatch");
    // Limit kind: protocol — the pull-files endpoint cannot attest completeness at its 3,000-file ceiling.
    if (evidence.files.length === 0 || evidence.files.length >= 3_000 || new Set(evidence.files).size !== evidence.files.length || evidence.files.some(file => !file || file.includes("\0") || file.split("/").some(part => part === "" || part === "." || part === ".."))) return uncertain("source_evidence_incomplete");
    if (!evidence.files.some(file => /^(?:src|scripts|packages|deploy)\//.test(file) || file.startsWith(".github/workflows/"))) return refuse("no_product_source_change");
    const receipt = { pr: pr.url, head: pr.headRefOid, files: [...evidence.files] };
    const description = "Verified merged source receipt: " + JSON.stringify(receipt);
    const summary = validateDecisionSummary(entry.summary ? { ...entry.summary, what_happened: entry.summary.what_happened + "\n" + description } : {
      headline: "Review the hand-route feedback closure",
      what_happened: description,
      decision: "Review this lifecycle proposal before accepting the feedback as resolved.",
      options: [
        { label: "Accept", consequence: "Accept the lifecycle change through the normal reviewed landing." },
        { label: "Keep", consequence: "Keep the feedback open if this source repair does not resolve it." },
      ],
    });
    if (!summary) return refuse("source_receipt_exceeds_existing_summary_contract");
    const result = landFeedbackStatusContent(root, relPath, stringifyYaml({ ...entry, status: "accepted", proposal_pr: pr.url, summary }), land);
    if (result.error) return uncertain("landing_queue_not_confirmed: " + result.error);
    if (result.queued === undefined) return uncertain("landing_queue_acknowledgement_missing");
    if (!result.queued.includes(relPath)) return uncertain("landing_queue_expected_path_absent");
    return { id: entry.id, outcome: "proposed", reason: "verified_source_queued_for_review", evidence: receipt };
  });
}

/**
 * W1-T1257: decorate reconciled entries with `discharged`/`dischargeUndecidable` via trace.ts's
 * `feedbackDischargeState`. Reuse the caller's fresh plan and batched `statusGithub`; reload no PRs
 * and never change `status:` or call `setFeedbackStatus`.
 */
export function decorateFeedbackDischarge(
  entries: ReconciledFeedbackEntry[],
  plan: Plan,
  statusGithub: GitHub,
): ReconciledFeedbackEntry[] {
  const filed = new Map(entries.map((entry) => [entry.id, plan.tasks.filter((t) => t.origin === feedbackOriginTag(entry.id)).map((t) => t.id)]));
  return decorateFeedbackDischargeByTasks(entries, filed, statusGithub);
}

/** {@link decorateFeedbackDischarge} over each entry's already-resolved filed task ids, answered from one merged index. */
export function decorateFeedbackDischargeByTasks(
  entries: ReconciledFeedbackEntry[],
  filedTasks: ReadonlyMap<string, string[]>,
  statusGithub: GitHub,
): ReconciledFeedbackEntry[] {
  const github = indexedDischargeGithub(statusGithub);
  return entries.map((entry) => {
    const { state } = feedbackDischargeStateForTasks(filedTasks.get(entry.id) ?? [], github);
    if (state === "discharged") return { ...entry, discharged: true };
    if (state === "undecidable") return { ...entry, dischargeUndecidable: true };
    return entry;
  });
}

/** W1-T5524: one queue read per request; a failed read marks every entry `landingUnknown`, never "nothing queued". */
function decorateFeedbackLanding(entries: ReconciledFeedbackEntry[], deps: PanelGraphDeps): ReconciledFeedbackEntry[] {
  try {
    return overlayQueuedFeedbackEntries(entries, deps.inboxRoot) as ReconciledFeedbackEntry[];
  } catch (error) {
    deps.logProjection?.("serve.feedback_landing_queue_unreadable", { route: "/v1/feedback", reason: String((error as Error)?.message ?? error) });
    return entries.map((entry) => ({ ...entry, landingUnknown: true }));
  }
}

/** GET /v1/feedback[?status=<status>] — the feedback inbox, read-scoped. */
export function buildFeedbackInboxRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route {
  return {
    method: "GET",
    path: "/v1/feedback",
    scope: "read",
    handler: async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const statusParam = url.searchParams.get("status");
      if (statusParam !== null && !(FEEDBACK_STATUSES as readonly string[]).includes(statusParam)) {
        sendJson(res, 400, { error: "invalid_request", detail: `status must be one of ${FEEDBACK_STATUSES.join(", ")}` });
        return;
      }
      // A bare GET is every entry, as before; `?limit=` or `?cursor=` answers one page with a `page` envelope.
      const paged = url.searchParams.has("limit") || url.searchParams.has("cursor");
      const pageRequest = paged ? readPageRequest(url.searchParams, 100, 500) : undefined;
      if (pageRequest && "error" in pageRequest) {
        sendJson(res, 400, { error: "invalid_request", detail: pageRequest.error });
        return;
      }
      // The entries and a fresh plan parse come off-thread when serve wired a worker (W1-T4454). Fail-soft:
      // an unreadable plan degrades to no discharge flags, never a 500 over a decoration.
      const publicPlan = readPlanSnapshot?.();
      const snapshot = publicPlan && consolePanelPlan(deps, publicPlan);
      const input = { root: deps.root, planPath: deps.planPath, ledgerPath: deps.ledgerPath, ...(snapshot ? { taskOrigins: taskOriginsOf(snapshot) } : {}) };
      let projected = deps.projectFeedback ? await deps.projectFeedback(input) : computeFeedbackProjectionSync(input);
      if (!projected.ok) {
        deps.logProjection?.("serve.projection_worker_fallback", { route: "/v1/feedback", reason: projected.reason });
        projected = computeFeedbackProjectionSync(input);
      }
      const { entries: listed, filedTasks } = projected as Extract<FeedbackProjectionOutcome, { ok: true }>;
      // A read writes nothing: the slow lane persists each merged proposal's `accepted` (P4-T07).
      const reconciled = projectReconciledFeedback(listed, deps.statusGithub);
      const discharged = filedTasks ? decorateFeedbackDischargeByTasks(reconciled, new Map(filedTasks), deps.statusGithub) : reconciled;
      const decorated = deps.feedbackLand ? decorateFeedbackLanding(discharged, deps) : discharged;
      const entries = statusParam ? decorated.filter((e) => e.status === statusParam) : decorated;
      if (!pageRequest) sendJson(res, 200, { entries });
      else {
        const { items, page } = readPage(entries, (e) => e.id, pageRequest);
        sendJson(res, 200, { entries: items, page });
      }
    },
  };
}

// ── POST /v1/feedback — submit feedback (origin=ui), or answer a grill via `replyTo` ─────────

interface SubmitFeedbackInput {
  text: string;
  attachments: string[];
  replyTo?: string;
  expansion?: FeedbackExpansion | null;
  submissionKey?: string;
}

/**
 * `attachments` accepts only http(s), preventing daemon-local path resolution. Revalidate the
 * operator-confirmed {@link FeedbackExpansion} (W1-T350); `submissionKey` (W1-T2302) is opaque,
 * checked only for non-emptiness.
 */
function validateSubmitFeedback(body: unknown): { error: string } | SubmitFeedbackInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.text !== "string" || !body.text.trim()) return { error: "text is required" };
  let attachments: string[] = [];
  if (body.attachments !== undefined) {
    if (!Array.isArray(body.attachments) || !body.attachments.every((a) => typeof a === "string")) {
      return { error: "attachments must be an array of strings" };
    }
    attachments = body.attachments as string[];
    const nonLink = attachments.find((a) => !/^https?:\/\//i.test(a));
    if (nonLink !== undefined) {
      return {
        error: `attachments submitted from the panel must be http(s) links, not local paths (a path would resolve against the daemon's own filesystem) — got ${JSON.stringify(nonLink)}`,
      };
    }
  }
  if (body.replyTo !== undefined && (typeof body.replyTo !== "string" || !body.replyTo.trim())) {
    return { error: "replyTo must be a non-empty string when present" };
  }
  if (body.submissionKey !== undefined && (typeof body.submissionKey !== "string" || !body.submissionKey.trim())) {
    return { error: "submissionKey must be a non-empty string when present" };
  }
  let expansion: FeedbackExpansion | null | undefined;
  if (body.expansion !== undefined && body.expansion !== null) {
    expansion = validateFeedbackExpansion(body.expansion);
    if (expansion === null) return { error: "expansion, when present, must be a valid four-section FeedbackExpansion" };
  } else if (body.expansion === null) {
    expansion = null;
  }
  return {
    text: body.text,
    attachments,
    replyTo: body.replyTo as string | undefined,
    expansion,
    submissionKey: body.submissionKey as string | undefined,
  };
}

/** The 400 refusal for a `replyTo` that cannot be answered, else undefined. Status reads from fetched origin/main, else the
 *  checkout, else the landing queue; an answering entry in the checkout or queue refuses too, as main lags the reply. */
function replyRefusal(root: string, replyTo: string, queued: ReadonlyMap<string, QueuedFeedbackRecord>): { refused: string } | undefined {
  return replyRefusalFor(root, replyTo, queued, () =>
    execFileSync("git", ["-C", root, "show", `origin/main:${feedbackEntryRepoPath(replyTo)}`], { encoding: "utf8", stdio: "pipe" }));
}

/** {@link replyRefusal}'s judgement, given how to read the record's origin/main blob (a throw: unreadable). The
 *  daemon-loop GitHub-reply reader (W1-T8511) passes a blob it read asynchronously, so it checks the SAME `grilling`
 *  status without a synchronous spawn on the loop. */
export function replyRefusalFor(
  root: string,
  replyTo: string,
  queued: ReadonlyMap<string, QueuedFeedbackRecord>,
  readMainBlob: () => string,
): { refused: string } | undefined {
  let target: FeedbackEntry;
  let source = "origin/main";
  try {
    target = parseYaml(readMainBlob()) as FeedbackEntry;
  } catch {
    source = "the checkout (origin/main unreadable)";
    try {
      target = readFeedbackEntry(root, replyTo);
    } catch {
      const queuedTarget = queued.get(feedbackEntryRepoPath(replyTo));
      if (!queuedTarget) return { refused: `replyTo names no known feedback entry "${replyTo}"` };
      source = "the landing queue (origin/main unreadable)";
      target = queuedTarget as unknown as FeedbackEntry;
    }
  }
  if (target.status !== "grilling") {
    return { refused: `feedback#${replyTo} is not parked at grilling (status: ${target.status}, read from ${source}) — nothing to answer` };
  }
  const inCheckout = listFeedback(root).find((e) => e.reply_to === replyTo);
  const answering = inCheckout ?? ([...queued.values()] as unknown as FeedbackEntry[]).find((e) => e.reply_to === replyTo);
  if (!answering) return undefined;
  return {
    refused: `feedback#${replyTo} is parked at grilling (status: grilling, read from ${source}) but ${inCheckout ? "the checkout" : "the landing queue"} already holds feedback#${answering.id} answering it — nothing to answer`,
  };
}

/** W1-T5628: the landing queue a dedup, reply or trace reads; unreadable, it answers 503 and returns undefined. */
function readQueueForCheck(deps: PanelGraphDeps, route: string, res: ServerResponse): Map<string, QueuedFeedbackRecord> | undefined {
  try {
    return readQueuedFeedbackRecords(deps.inboxRoot);
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    deps.logProjection?.("serve.feedback_landing_queue_unreadable", { route, reason });
    sendJson(res, 503, { error: "landing_queue_unreadable", detail: `the landing queue could not be read, so nothing is answered blind: ${reason}` });
    return undefined;
  }
}

/** One feedback submission, already validated and refusal-checked by its caller. */
export interface FeedbackReplyInput {
  text: string;
  attachments?: string[];
  replyTo?: string;
  expansion?: FeedbackExpansion | null;
  submissionKey?: string;
  origin: FeedbackOrigin;
}

/**
 * W1-T8511: console and escalation-answers.ts GRILL replies share these writes: capture `reply_to`,
 * set the target's `answered`/`answered_by`, and queue both under `inboxRoot` for landing.
 * The caller owns validation, `submissionKey` dedup and the `grilling` check ({@link replyRefusalFor});
 * `deps` supplies the checkout, queue root and landing bridge.
 */
export function captureFeedbackReply(
  deps: Pick<PanelGraphDeps, "root" | "inboxRoot" | "feedbackLand">,
  input: FeedbackReplyInput,
  continuation?: CanonicalGrillContinuation,
  capture: typeof captureFeedback = (root, opts) => stageFeedbackCapture(root, deps.inboxRoot, opts).entry,
): { entry: FeedbackEntry; landingError?: string } {
  if (continuation !== undefined) {
    const id = input.replyTo;
    if (id === undefined || !input.submissionKey || deps.feedbackLand === undefined || continuation.root !== resolve(deps.root)
      || continuation.inboxRoot !== resolve(deps.inboxRoot)) {
      throw new Error("canonical grill continuation has no matching scoped parent and stable reply identity");
    }
    // Last check before the first capture: preserve a newer queued decision or competing
    // answer instead of creating a reply against evidence that changed during the async read.
    const queued = readQueuedFeedbackRecords(deps.inboxRoot);
    const current = qualifyCanonicalGrillContinuation(deps.root, deps.inboxRoot, id,
      queued.get(feedbackEntryRepoPath(id)), continuation.canonical);
    if (current === undefined || current.pendingFingerprint !== continuation.pendingFingerprint
      || current.canonicalFingerprint !== continuation.canonicalFingerprint) {
      throw new Error("canonical grill continuation refused: captured pending identity or canonical metadata changed");
    }
    const refusal = replyRefusalFor(deps.root, id, queued, () => JSON.stringify(current.canonical));
    if (refusal) throw new Error(`canonical grill continuation refused: ${refusal.refused}`);
  }
  const raw = input.replyTo !== undefined ? `[answer to feedback#${input.replyTo}] ${input.text}` : input.text;
  const land = { stateRoot: deps.inboxRoot };
  const entry = capture(deps.root, {
    raw,
    attachments: input.attachments ?? [],
    origin: input.origin,
    expansion: input.expansion,
    replyTo: input.replyTo,
    submissionKey: input.submissionKey,
    land,
  });
  let landingError: string | undefined;
  try {
    // A staged capture has already left the checkout; the check below still proves that it reached the queue.
    const staged = !existsSync(feedbackEntryPath(deps.root, entry.id)) ? { error: undefined }
      : queueFeedbackRecord(deps.root, feedbackEntryRepoPath(entry.id), deps.inboxRoot);
    const flipped = input.replyTo !== undefined && deps.feedbackLand ? [input.replyTo] : [];
    if (input.replyTo !== undefined) {
      stageFeedbackStatus(deps.root, input.replyTo, "answered", { answeredBy: entry.id,
        ...(continuation ? { canonicalBase: continuation.canonical } : {}), ...(deps.feedbackLand ? { land } : {}) });
    }
    const inQueue = new Set(queuedFeedbackLandings(deps.inboxRoot));
    const unqueued = [entry.id, ...flipped].map(feedbackEntryRepoPath).filter((rel) => !inQueue.has(rel));
    if (unqueued.length > 0) landingError = staged.error ?? `not queued: ${unqueued.join(", ")}`;
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    landingError = reason;
  }
  return landingError === undefined ? { entry } : { entry, landingError };
}

/**
 * POST /v1/feedback: write-scoped, always `origin: ui`, ledgers `panel.feedback_submitted`.
 * `replyTo` requires a `grilling` target (else 404/400); only this path writes `answered`, with
 * both edge ends durable (W1-T2278). Check `submissionKey` first: repeats return the existing entry
 * with no other effects (W1-T2302). Incident history: docs/forensics/panel-graph.md.
 */
export function buildSubmitFeedbackRoute(deps: PanelGraphDeps): Route {
  return {
    method: "POST",
    path: "/v1/feedback",
    scope: "write",
    // W1-T404: LOW — bookkeeping, trivially reversible (capture-only).
    tier: "low",
    handler: jsonAction(validateSubmitFeedback, (input, req, res) => {
      const queued = readQueueForCheck(deps, "/v1/feedback", res);
      if (!queued) return;
      if (input.submissionKey) {
        const existing = findFeedbackBySubmissionKey(deps.root, input.submissionKey, deps.inboxRoot);
        if (existing) {
          sendJson(res, 200, { ok: true, entry: existing });
          return;
        }
      }
      if (input.replyTo !== undefined) {
        const refusal = replyRefusal(deps.root, input.replyTo, queued);
        if (refusal) {
          sendJson(res, 400, { error: "invalid_request", detail: refusal.refused });
          return;
        }
      }
      const origin = bearerTokenId(req);
      const { entry, landingError } = captureFeedbackReply(deps, { ...input, origin: "ui" }, undefined, captureFeedback);
      appendPanelLedger(deps.ledgerPath, "panel.feedback_submitted", entry.id, origin, {
        origin_field: entry.origin,
        reply_to: input.replyTo ?? null,
        ...(landingError === undefined ? { landing: "queued" } : { landing_error: landingError }),
      });
      sendJson(res, 200, { ok: true, entry, ...(landingError === undefined ? { landing: "queued" } : {}) });
    }),
  };
}

// ── POST /v1/feedback/preview — expand a draft WITHOUT filing anything (W1-T350) ────────────

interface PreviewFeedbackInput {
  text: string;
  replyTo?: string;
}

/** Same `replyTo` shape POST /v1/feedback validates, so the console never arms a Confirm the
 *  write itself would then 400 on. No `attachments`/`expansion`: a preview stores nothing. */
function validatePreviewFeedback(body: unknown): { error: string } | PreviewFeedbackInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.text !== "string" || !body.text.trim()) return { error: "text is required" };
  if (body.replyTo !== undefined && (typeof body.replyTo !== "string" || !body.replyTo.trim())) {
    return { error: "replyTo must be a non-empty string when present" };
  }
  return { text: body.text, replyTo: body.replyTo as string | undefined };
}

/**
 * POST /v1/feedback/preview: write-scoped model call returning {@link FeedbackExpansion}, filing
 * nothing. Validate `replyTo` as submission does. Missing `expandFeedback`, throws and rejected
 * responses fail open to 200 `{ expansion: null }`; the console can still file plain feedback.
 */
export function buildPreviewFeedbackRoute(deps: PanelGraphDeps): Route {
  return {
    method: "POST",
    path: "/v1/feedback/preview",
    scope: "write",
    // W1-T404: LOW — bookkeeping, trivially reversible (files nothing, W1-T350).
    tier: "low",
    handler: jsonAction(validatePreviewFeedback, async (input, _req, res) => {
      if (input.replyTo !== undefined) {
        const queued = readQueueForCheck(deps, "/v1/feedback/preview", res);
        if (!queued) return;
        const refusal = replyRefusal(deps.root, input.replyTo, queued);
        if (refusal) {
          sendJson(res, 400, { error: "invalid_request", detail: refusal.refused });
          return;
        }
      }
      if (!deps.expandFeedback) {
        sendJson(res, 200, { expansion: null });
        return;
      }
      const fewShot = recentFeedbackFewShot(deps.root);
      const expansion = await expandFeedbackDraft(input.text, fewShot, { expand: deps.expandFeedback });
      sendJson(res, 200, { expansion });
    }),
  };
}

// ── GET /v1/trace — the plan→task→PR provenance graph ──────────────────────

/**
 * GET /v1/trace?id=<task-id-or-feedback-id>: read-scoped, like `rmd trace <id>`.
 * Known tasks trace reverse through origin; feedback traces forward to PR/tasks/runs.
 * Return both {@link TraceChain} and its rendered text tree.
 */
export function buildTraceRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route {
  return {
    method: "GET",
    path: "/v1/trace",
    scope: "read",
    handler: (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const id = url.searchParams.get("id");
      if (!id || !id.trim()) {
        sendJson(res, 400, { error: "invalid_request", detail: "?id=<task-id-or-feedback-id> is required" });
        return;
      }

      const plan = consolePanelPlan(deps, readPanelPlan(deps, readPlanSnapshot));
      const ledgerLines = readLedgerLines(deps.ledgerPath);
      const task = plan.byId.get(id);

      let chain: TraceChain;
      if (task) {
        let feedbackEntry: FeedbackEntry | undefined;
        if (task.origin?.startsWith("feedback#")) {
          const feedbackId = task.origin.slice("feedback#".length);
          try {
            feedbackEntry = readFeedbackEntry(deps.root, feedbackId);
          } catch {
            // origin names an entry that no longer resolves: render without it, as traceCommand does.
          }
        }
        chain = traceReverse(task, { plan, ledgerLines, github: deps.github }, feedbackEntry);
      } else {
        let entry: FeedbackEntry | undefined;
        try {
          entry = readFeedbackEntry(deps.root, id);
        } catch {
          // Not in the checkout: a console capture is only queued until it lands (W1-T5628).
          const queued = readQueueForCheck(deps, "/v1/trace", res);
          if (!queued) return;
          entry = queued.get(feedbackEntryRepoPath(id)) as unknown as FeedbackEntry | undefined;
        }
        if (!entry) {
          sendJson(res, 404, { error: "not_found", detail: `'${id}' is neither a known task id nor a feedback entry` });
          return;
        }
        chain = traceForward(entry, { plan, ledgerLines, github: deps.github });
      }
      sendJson(res, 200, { chain, rendered: renderTraceChain(chain) });
    },
  };
}

// ── POST /v1/feedback/decision — accept or reject a proposal ───────────────

interface ProposalDecisionInput {
  id: string;
  decision: "accept" | "reject";
}

function validateProposalDecision(body: unknown): { error: string } | ProposalDecisionInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.id !== "string" || !body.id.trim()) return { error: "id is required" };
  if (body.decision !== "accept" && body.decision !== "reject") {
    return { error: 'decision must be "accept" or "reject"' };
  }
  return { id: body.id, decision: body.decision };
}

/**
 * POST /v1/feedback/decision — write-scoped. Accept or reject a `proposed` entry over a proposal PR
 * lib/triage.ts already opened. Only a `proposed` entry can be decided (400 otherwise — a precondition
 * `setFeedbackStatus` does not enforce). Ledgers `panel.proposal_accepted`/`panel.proposal_rejected`
 * with the panel's bearer as `origin`. W1-T5460: the flip QUEUES under `inboxRoot` for the landing sweep;
 * W1-T5627: a queued decision is the entry's status, and an unreadable queue refuses (503).
 */
export function buildProposalDecisionRoute(deps: PanelGraphDeps): Route {
  return {
    method: "POST",
    path: "/v1/feedback/decision",
    scope: "write",
    // W1-T404: LOW — bookkeeping, trivially reversible (accept/reject a proposal's status).
    tier: "low",
    handler: jsonAction(validateProposalDecision, (input, req, res) => {
      let entry: FeedbackEntry;
      try {
        entry = readFeedbackEntry(deps.root, input.id);
      } catch {
        sendJson(res, 404, { error: "not_found", detail: `no feedback entry "${input.id}"` });
        return;
      }
      if (deps.feedbackLand) {
        try {
          entry = overlayQueuedFeedback(entry, readQueuedFeedbackRecords(deps.inboxRoot));
        } catch (error) {
          const reason = String((error as Error)?.message ?? error);
          deps.logProjection?.("serve.feedback_landing_queue_unreadable", { route: "/v1/feedback/decision", reason });
          sendJson(res, 503, {
            error: "landing_queue_unreadable",
            detail: `feedback#${input.id}'s landing queue could not be read, so it is never decided blind: ${reason}`,
          });
          return;
        }
      }
      if (entry.status !== "proposed") {
        sendJson(res, 400, {
          error: "invalid_request",
          detail: `feedback#${input.id} is not awaiting a decision (status: ${entry.status})`,
        });
        return;
      }
      const status = input.decision === "accept" ? "accepted" : "rejected";
      const origin = bearerTokenId(req);
      const updated = setFeedbackStatus(
        deps.root,
        input.id,
        status,
        deps.feedbackLand ? { land: { ...deps.feedbackLand, stateRoot: deps.inboxRoot } } : {},
      );
      const queued = deps.feedbackLand !== undefined && queuedFeedbackLandings(deps.inboxRoot).includes(feedbackEntryRepoPath(input.id));
      appendPanelLedger(deps.ledgerPath, input.decision === "accept" ? "panel.proposal_accepted" : "panel.proposal_rejected", input.id, origin, {
        proposal_pr: updated.proposal_pr,
        ...(queued ? { landing: "queued" } : {}),
      });
      sendJson(res, 200, { ok: true, id: input.id, status: updated.status, proposalPr: updated.proposal_pr, ...(queued ? { landing: "queued" } : {}) });
    }),
  };
}

// ── GET /v1/drain/preview — the would-drain queue as ordered task cards ────

/** Parse `?max=<n>` off a request URL — a positive integer, or an error string. `undefined` when the param is absent (the natural {@link DrainOpts.max} default applies downstream). */
function parseMaxParam(url: URL): { max?: number } | { error: string } {
  const raw = url.searchParams.get("max");
  if (raw === null) return {};
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return { error: "max must be a positive number" };
  return { max: n };
}

function consolePanelPlan(deps: PanelGraphDeps, plan: Plan): Plan {
  const catalog = serveBoardCatalogs({ plan, ledgerPath: deps.ledgerPath });
  return catalog?.outcome === "ok" ? catalog.plan ?? plan : plan;
}

/** The read snapshot stays a separate capability from the write-route dependencies. */
function readPanelPlan(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Plan {
  return readPlanSnapshot?.() ?? loadPlan(deps.planPath);
}

function withPlanSource<B extends object>(deps: PanelGraphDeps, body: B): B | (B & { planSource: PlanSourceOutcome }) {
  const planSource = deps.readPlanSource?.();
  return planSource === undefined ? body : { ...body, planSource };
}

/** W1-T5639: 503 when `readPlanSource` says the plan was never read; its placeholder would invent counts and decisions. */
function refusePlanSourceUnavailable(deps: PanelGraphDeps, res: ServerResponse): boolean {
  const planSource = deps.readPlanSource?.();
  if (planSource?.state !== "unavailable") return false;
  res.setHeader("retry-after", "5");
  sendJson(res, 503, { error: "plan_source_unavailable", detail: `serve has not read the plan yet: ${planSource.failure.reason}`, planSource });
  return true;
}

/** `Task` preserves `plan_refs`, so a process-owned plan needs no second shard traversal. */
function planRefsFromSnapshot(plan: Plan): Map<string, string[]> {
  const refs = new Map<string, string[]>();
  for (const task of plan.tasks) {
    if (task.plan_refs) refs.set(task.id, task.plan_refs);
  }
  return refs;
}

/**
 * GET /v1/drain/preview[?max=<n>][&until=<id>] — read-scoped. The would-drain queue (W1-T140) as
 * ordered task cards: reads the process snapshot, re-derives merged status via `projectPlan` (the
 * same projection `GET /v1/status` uses), and renders `drain.ts`'s own `buildDrainPreview`.
 */
export function buildDrainPreviewRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route {
  return {
    method: "GET",
    path: "/v1/drain/preview",
    scope: "read",
    handler: (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const parsedMax = parseMaxParam(url);
      if ("error" in parsedMax) {
        sendJson(res, 400, { error: "invalid_request", detail: parsedMax.error });
        return;
      }
      const opts: DrainOpts = { max: parsedMax.max, until: url.searchParams.get("until") ?? undefined };

      const plan = readPanelPlan(deps, readPlanSnapshot);
      const projection = projectPlan(plan, { ledgerPath: deps.ledgerPath, github: deps.statusGithub, writeCreditStore: SERVE_KEEPS_CREDITS_IN_MEMORY });
      const isMerged = (id: string) => projection.get(id)?.merged ?? false;
      const cards = buildDrainPreview(plan, isMerged, opts);
      sendJson(res, 200, { cards });
    },
  };
}

// GET /v1/plan/view (W1-T315): progress uses the GitHub projection shared by drain-preview/status,
// never decorative plan `status:`. On read failure, carry the last reading as unknown with its age.
// Frontier uses drain.ts's `runnableCandidates`; held tasks retain the selector's reason.
// Read-only: no dispatch or Now-tab run/daemon/deploy state. History: docs/forensics/panel-graph.md.

/** Aggregate task counts for the workstream, derived from GitHub — never from the plan's own
 *  decorative `status:` field (see this section's header). */
export interface PlanProgress {
  /** Absent only on a first-ever reading taken during an outage — never a fabricated 0. */
  done?: number;
  inFlight?: number;
  queued?: number;
  total?: number;
  /** True when this reading is carried forward because GitHub could not be read this cycle. */
  unknown: boolean;
  /** When the counts were current — the fresh time, or the last successful one under `unknown`. */
  asOf?: string;
  unavailableReason?: string;
}

/**
 * The last {@link PlanProgress} reading successfully observed — an in-memory snapshot for one
 * `rmd serve` process lifetime, never persisted to disk (a restart starts with no last-known
 * reading, falling back to `unknown`).
 */
export interface PlanProgressCache {
  last?: { done: number; inFlight: number; queued: number; total: number; asOf: string };
}

export function createPlanProgressCache(): PlanProgressCache {
  return {};
}

/**
 * Computes {@link PlanProgress} from an already-derived projection (the caller's one
 * `projectPlan()` call). Makes no GitHub call of its own beyond `readFailed()`/
 * `readFailureReason()`, so it can never become a second per-task fetch path.
 */
export function computePlanProgress(
  plan: Plan,
  projection: Map<string, StatusProjection>,
  github: Pick<GitHub, "readFailed" | "readFailureReason">,
  cache: PlanProgressCache,
  now: () => number = Date.now,
): PlanProgress {
  if (github.readFailed?.()) {
    const unavailableReason = github.readFailureReason?.() ?? "unknown";
    if (!cache.last) return { unknown: true, unavailableReason }; // no last-known reading yet — UNKNOWN with no numbers, never a fabricated 0
    return { ...cache.last, unknown: true, unavailableReason };
  }
  let done = 0;
  let inFlight = 0;
  let queued = 0;
  for (const task of plan.tasks) {
    const p = projection.get(task.id);
    if (p?.merged) done++;
    else if (p?.status === "running") inFlight++;
    else queued++;
  }
  const total = plan.tasks.length;
  const asOf = new Date(now()).toISOString();
  cache.last = { done, inFlight, queued, total, asOf };
  return { done, inFlight, queued, total, unknown: false, asOf };
}

/** Why a frontier row is where it is — a fixed set of four rendered kinds. `"verify-human"`
 *  stays a member of this type ({@link frontierFilterReason} still classifies it) but never
 *  reaches a {@link FrontierRow}: those tasks are permanently parked, not temporarily held, so
 *  {@link buildPlanFrontier} excludes them from the frontier entirely. */
export type FrontierReasonKind = "file-order" | "unmet-dependency" | "circuit-breaker" | "blocked" | "verify-human";

export interface FrontierRow {
  id: string;
  title: string;
  runnable: boolean;
  reasonKind: FrontierReasonKind;
  /** Derived from the same fact that classified this row — never a hand-written blurb. */
  reason: string;
}

/**
 * Reason text for a task {@link runnableCandidates} declined via a {@link DispatchFilterReason}.
 * `"already-merged"`, `"verify-not-auto"` and `"credit-indeterminate"` return `undefined` — done,
 * permanently parked, or unread (W1-T2675): no row. W1-T5410: every other reason names ITSELF, and
 * the switch is exhaustive, so a new union arm fails the build here instead of inheriting the
 * unmet-dependency sentence. `unmetDependencies` is re-consulted (a pure DAG walk) only to name ids.
 */
export function frontierFilterReason(
  plan: Plan,
  task: Task,
  reason: DispatchFilterReason,
  isMerged: MergedSet,
): { kind: FrontierReasonKind; reason: string } | undefined {
  const held = (text: string) => ({ kind: "blocked" as const, reason: text });
  switch (reason) {
    case "already-merged":
    case "verify-not-auto":
    case "credit-indeterminate":
      return undefined;
    case "blocked":
      return held(task.note ? `blocked — ${task.note}` : `${task.id}'s own status is blocked`);
    case "held":
      return held(task.note ? `on a deliberate dispatch hold — ${task.note}` : "on a deliberate dispatch hold — a person or a later task releases it");
    case "retired":
      return held(`retired (${task.retirement ?? "retired"}) — a retirement record; it will never be built and does not clear on its own`);
    case "foreign-repo":
      return held(`targets repo ${task.repo}, not the repo this daemon builds — another daemon's to dispatch`);
    case "operator-build":
      return held(`edits ${workflowPaths(task).join(", ")}, which the fleet App cannot push — needs an operator build`);
    case "held-pre-dispatch-refusal":
      return held("the same pre-dispatch refusal was already escalated — held until the task contract changes");
    case "continued-this-pass":
      return held("continued earlier this drain pass — not re-offered until the next pass");
    case "run-branch-already-pushed":
      return held(`a run branch for ${task.id} is already pushed to origin — not re-dispatched while it stands`);
    case "status-done-without-credit":
      return held(`status: ${task.status} with no merged credit for ${task.id} — held; close it as blocked with a retirement`);
    case "unmet-deps": {
      const ids = unmetDependencies(plan, task, (t) => isMerged(t.id));
      return {
        kind: "unmet-dependency",
        reason: `blocked on unmet dependenc${ids.length === 1 ? "y" : "ies"}: ${ids.join(", ") || "(none resolved)"}`,
      };
    }
    default: {
      const unhandled: never = reason;
      throw new Error(`frontierFilterReason: unhandled dispatch filter reason ${String(unhandled)}`);
    }
  }
}

/** How many frontier rows GET /v1/plan/view renders absent an explicit `?frontier=<n>`. */
export const DEFAULT_FRONTIER_LIMIT = 8;

/**
 * The next `limit` frontier rows in the same order the dispatcher would take them: binds
 * the dispatcher's eligibility predicate for membership, never re-deriving it. A runnable
 * row names its file-order rank; a row held for a temporary reason still renders, never omitted.
 * Done tasks and permanently-parked `verify:human` tasks are excluded from the row budget
 * entirely — see {@link frontierFilterReason}. A task named by no filter reason is skipped, never
 * guessed at.
 */
export function buildPlanFrontier(
  plan: Plan,
  isMerged: MergedSet,
  limit: number,
  ledgerLines: ReadonlyArray<Record<string, unknown>>,
  maxDispatches: number = DEFAULT_MAX_TASK_DISPATCHES,
  // Appended last so no positional caller shifts (W1-T2675). Lets this view tell "merge credit
  // unread" from "genuinely has none" instead of rendering the first as an ordinary candidate.
  isCreditIndeterminate?: (taskId: string) => boolean,
): FrontierRow[] {
  const heldReasons = new Map<string, { kind: FrontierReasonKind; reason: string }>();
  // W1-T3523's stale-orphan check needs the newest ledger timestamp. Reuse the existing index
  // while this frontier evaluates every candidate, instead of repeatedly scanning the same ledger.
  const index = buildLedgerIndex(ledgerLines);
  const isCircuitTripped = (id: string) => isDispatchBreakerTripped(ledgerLines, id, maxDispatches, index);
  // Classify every non-merged task with the dispatcher's own predicate. This view consumes only
  // membership, not a disjoint lane pack; packing all N candidates was quadratic and blocked
  // serve's event loop for the entire cold operator-activity prewarm.
  const eligibleIds = runnableCandidateIds(plan, isMerged, {
    isCreditIndeterminate,
    onFiltered: (task, reason) => {
      const r = frontierFilterReason(plan, task, reason, isMerged);
      if (r) heldReasons.set(task.id, r);
    },
    isCircuitTripped,
    onCircuitBreak: (task) => {
      const dispatches = dispatchesWithoutNewOwnedPr(ledgerLines, task.id, index);
      heldReasons.set(task.id, {
        kind: "circuit-breaker",
        reason: `dispatch circuit tripped (${dispatches}/${maxDispatches} dispatches since the last owned PR) — resets only on a fresh owned PR for ${task.id}`,
      });
    },
  });
  const rows: FrontierRow[] = [];
  let rank = 0;
  for (const task of dispatchOrder(plan.tasks)) {
    if (rows.length >= limit) break;
    if (isMerged(task.id)) continue; // done — not part of "what's next"
    if (eligibleIds.has(task.id)) {
      rank++;
      rows.push({
        id: task.id,
        title: task.title,
        runnable: true,
        reasonKind: "file-order",
        reason: rank === 1 ? "head of file order — the dispatcher's next pick" : `file order, ${rank - 1} runnable task${rank - 1 === 1 ? "" : "s"} ahead of it`,
      });
      continue;
    }
    const held = heldReasons.get(task.id);
    if (held) rows.push({ id: task.id, title: task.title, runnable: false, reasonKind: held.kind, reason: held.reason });
  }
  return rows;
}

// ── GET /v1/operator-activity — one bounded operator story (W1-T3852) ──────

export const OPERATOR_ACTIVITY_CONTRACT_VERSION = "operator-activity-v2" as const;
/** PRIMARY CONTROL: the projection's response item bound, enforced before serialization. */
export const OPERATOR_ACTIVITY_MAX_ITEMS = 200;
const OPERATOR_ACTIVITY_PLAN_KIND_MAX_ITEMS = Math.floor(OPERATOR_ACTIVITY_MAX_ITEMS / 3);

export type OperatorActivityState = "verified" | "stale" | "unavailable" | "unknown" | "not-collected";
export type OperatorActivityFreshness = "verified" | "stale" | "unavailable" | "unknown" | "not-collected";
export type OperatorActivityItemKind = "activity" | "workstream" | "artifact";

export type OperatorActivityItem = {
  id: string;
  kind: OperatorActivityItemKind;
  summary: string;
  source: string;
  observedAt: string;
  freshness: OperatorActivityFreshness;
  taskId?: string;
  repository?: string;
  state?: "active" | "blocked" | "queued" | "completed" | "unknown";
  reason?: string;
  href?: string;
};

export type OperatorActivityEnvelope =
  | {
      version: typeof OPERATOR_ACTIVITY_CONTRACT_VERSION;
      state: "verified" | "stale" | "unknown";
      source: string;
      observedAt: string;
      cursor: string;
      items: OperatorActivityItem[];
      truncated: boolean;
      truncatedKinds?: OperatorActivityItemKind[];
      reason?: string;
    }
  | {
      version: typeof OPERATOR_ACTIVITY_CONTRACT_VERSION;
      state: "unavailable" | "not-collected";
      source: string;
      observedAt: string;
      cursor?: string;
      reason: string;
      detail?: string;
    };

export interface OperatorActivityProjectionInput {
  plan: Plan;
  projection: ReadonlyMap<string, StatusProjection>;
  ledgerLines: ReadonlyArray<Record<string, unknown>> & { present?: boolean; torn?: number };
  /** The rows the workstream frontier reads, as `/v1/plan/view` does; defaults to `ledgerLines`. */
  frontierLedgerLines?: ReadonlyArray<Record<string, unknown>>;
  githubReadFailed?: boolean;
  githubFailureReason?: string;
  now?: () => number;
  source?: string;
}

function boundedActivityText(value: unknown, max = 240): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.trim().slice(0, max);
}

function activityTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}

function activityTaskId(row: Record<string, unknown>): string | undefined {
  return boundedActivityText(row.task_id, 160) ?? boundedActivityText(row.task, 160);
}

function activityRepository(row: Record<string, unknown>): string | undefined {
  const repository = boundedActivityText(row.repository, 200) ?? boundedActivityText(row.repo, 200);
  return repository && /^[^\s/]+\/[^\s/]+$/.test(repository) ? repository : undefined;
}

function activityId(row: Record<string, unknown>, observedAt: string, duplicate: number): string {
  const explicit = boundedActivityText(row.id, 160) ?? boundedActivityText(row.event_id, 160);
  if (explicit) return explicit;
  const step = boundedActivityText(row.step, 120) ?? "ledger";
  const task = activityTaskId(row) ?? "fleet";
  const run = boundedActivityText(row.run_id, 120) ?? "";
  return `activity:${step}:${task}:${run}:${observedAt}:${duplicate}`;
}

function activitySummary(row: Record<string, unknown>, taskId?: string): string | undefined {
  const step = boundedActivityText(row.step, 120);
  if (!step) return undefined;
  return taskId ? `${step} (${taskId})` : step;
}

/** Newest first, a millisecond's rows by their text: a rotation split reorders a tie's reads (2026-10-06 console). */
function rankedActivityRows(rows: ReadonlyArray<Record<string, unknown>>): Array<{ index: number; ms: number; occurredAt: string; row: Record<string, unknown> }> {
  const ranked: Array<{ index: number; ms: number; occurredAt: string; row: Record<string, unknown>; text?: string }> = [];
  rows.forEach((row, index) => {
    const occurredAt = activityTimestamp(row.ts);
    if (occurredAt && boundedActivityText(row.step, 120)) ranked.push({ index, ms: Date.parse(occurredAt), occurredAt, row });
  });
  const text = (r: (typeof ranked)[number]): string => (r.text ??= JSON.stringify(r.row));
  return ranked.sort((a, b) => b.ms - a.ms || (text(a) < text(b) ? -1 : text(a) > text(b) ? 1 : 0));
}

function activityRows(
  ledgerLines: ReadonlyArray<Record<string, unknown>>,
  observedAt: string,
): OperatorActivityItem[] {
  const duplicates = new Map<string, number>();
  return rankedActivityRows(ledgerLines).slice(0, OPERATOR_ACTIVITY_MAX_ITEMS).map(({ row, occurredAt }): OperatorActivityItem => {
    const taskId = activityTaskId(row);
    const key = `${boundedActivityText(row.step, 120) ?? "ledger"}:${taskId ?? "fleet"}:${occurredAt}`;
    const duplicate = duplicates.get(key) ?? 0;
    duplicates.set(key, duplicate + 1);
    return {
      id: activityId(row, occurredAt, duplicate),
      kind: "activity" as const,
      summary: activitySummary(row, taskId)!,
      source: `rmd:ledger:${boundedActivityText(row.step, 120) ?? "event"}`,
      observedAt: occurredAt,
      freshness: "verified" as const,
      ...(taskId ? { taskId } : {}),
      ...(activityRepository(row) ? { repository: activityRepository(row) } : {}),
    } satisfies OperatorActivityItem;
  });
}

/**
 * One rotation's rows reduced to those that could reach {@link activityRows}' bound: its newest
 * {@link OPERATOR_ACTIVITY_MAX_ITEMS} activities by {@link rankedActivityRows}' rank, kept in file order. The
 * union's newest items are the newest of these, and every row of an item's duplicate key ranked before it
 * is kept too, so each id's duplicate count is unchanged. A change here must bump
 * {@link OPERATOR_ACTIVITY_ROTATION_DIGEST}'s version: rows kept by the old rule would be served as the new rule's.
 */
export function operatorActivityCandidates(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rankedActivityRows(rows)
    .slice(0, OPERATOR_ACTIVITY_MAX_ITEMS)
    .map((r) => r.index)
    .sort((a, b) => a - b)
    .map((index) => rows[index]);
}

/** Where {@link operatorActivityCandidates}' rows of an archive are kept, so every reader of them saves work for the others. */
export const OPERATOR_ACTIVITY_ROTATION_DIGEST = { holder: "operator-activity", durableDigest: { reducerVersion: "1" } };

/**
 * The rows {@link activityRows} would show of the live file and the board window's archives together. It goes back one
 * archive at a time and skips each one stamped before the oldest row it would show: an archive's rows were written
 * before its stamp. The live file alone usually holds enough, so most reads open no archive.
 */
async function newestActivityRows(
  ledgerPath: string,
  live: ReadonlyArray<Record<string, unknown>>,
  rotations: LedgerRotationMemo,
): Promise<Array<Record<string, unknown>>> {
  let newest: Array<Record<string, unknown>> = [];
  let ranked = true;
  let pass: LedgerRotationMemoPass | undefined;
  const rankNewest = (): Array<Record<string, unknown>> => {
    if (!ranked) newest = operatorActivityCandidates(newest);
    ranked = true;
    return newest;
  };
  const oldestShownMs = (): number => rankNewest().length < OPERATOR_ACTIVITY_MAX_ITEMS ? Number.NEGATIVE_INFINITY
    : newest.reduce((oldest, row) => Math.min(oldest, Date.parse(String(row.ts))), Number.POSITIVE_INFINITY);
  await readLedgerUnionRecordsMemoized(dirname(ledgerPath), {
    ...rotations,
    pass: (opts) => {
      newest = [];
      return (pass = rotations.pass(opts));
    },
  }, {
    liveFirst: true, order: "newest-first", rotationWindowMs: STATUS_BOARD_WINDOW_MS, minRotations: STATUS_BOARD_MIN_ROTATIONS,
    readLiveRecords: () => live,
    onRecord: (row) => {
      newest.push(row);
      ranked = false;
    },
    // An archive still to be loaded read as empty here, so whether an older one is needed is asked again after the load.
    selectRotation: (entry) => pass!.missing().length === 0 &&
      !(Date.parse(rotationStampIso(basename(entry.path)) ?? "") < oldestShownMs()),
  });
  return rankNewest();
}

function workstreamRows(
  plan: Plan,
  projection: ReadonlyMap<string, StatusProjection>,
  ledgerLines: ReadonlyArray<Record<string, unknown>>,
  observedAt: string,
  githubReadFailed: boolean,
  githubFailureReason: string | undefined,
): OperatorActivityItem[] {
  const source = "rmd:/v1/plan/view";
  if (githubReadFailed) {
    return [{
      id: "workstream:plan",
      kind: "workstream",
      summary: "Plan workstream state is unknown until the status source is readable.",
      source,
      observedAt,
      freshness: "unknown",
      state: "unknown",
      reason: githubFailureReason ?? "status-source-unavailable",
      href: "/v1/plan/view",
    }];
  }
  const isMerged: MergedSet = (id) => projection.get(id)?.merged === true;
  const frontier = buildPlanFrontier(plan, isMerged, OPERATOR_ACTIVITY_MAX_ITEMS, ledgerLines);
  const rows = frontier.map((row): OperatorActivityItem => {
    const task = plan.byId.get(row.id);
    const projected = projection.get(row.id);
    const state = row.runnable ? "queued" : projected?.merged ? "completed" : projected?.status === "running" ? "active" : "blocked";
    return {
      id: `workstream:${row.id}`,
      kind: "workstream",
      summary: `${row.id}: ${boundedActivityText(task?.title, 180) ?? row.id} — ${row.reason}`,
      source,
      observedAt,
      freshness: "verified",
      taskId: row.id,
      ...(task?.repo ? { repository: task.repo } : {}),
      state,
      ...(row.reason ? { reason: row.reason } : {}),
      href: `/v1/trace?id=${encodeURIComponent(row.id)}`,
    };
  });
  if (rows.length > 0) return rows;
  return [{
    id: "workstream:plan",
    kind: "workstream",
    summary: "The plan has no unfinished runnable or held frontier rows.",
    source,
    observedAt,
    freshness: "verified",
    state: "completed",
    href: "/v1/plan/view",
  }];
}

function artifactRows(
  plan: Plan,
  projection: ReadonlyMap<string, StatusProjection>,
  workstreams: ReadonlyArray<OperatorActivityItem>,
  observedAt: string,
  freshness: OperatorActivityFreshness,
): OperatorActivityItem[] {
  const artifacts: OperatorActivityItem[] = [{
    id: "artifact:plan",
    kind: "artifact",
    summary: "Authoritative plan frontier",
    source: "rmd:/v1/plan/view",
    observedAt,
    freshness,
    href: "/v1/plan/view",
  }];
  for (const item of workstreams) {
    if (!item.taskId || artifacts.length >= OPERATOR_ACTIVITY_MAX_ITEMS) continue;
    const task = plan.byId.get(item.taskId);
    const p = projection.get(item.taskId);
    artifacts.push({
      id: `artifact:task:${item.taskId}`,
      kind: "artifact",
      summary: `Authoritative trace for ${item.taskId}${task?.title ? ` — ${boundedActivityText(task.title, 150)}` : ""}`,
      source: "rmd:/v1/trace",
      observedAt,
      freshness,
      taskId: item.taskId,
      ...(task?.repo ? { repository: task.repo } : {}),
      href: `/v1/trace?id=${encodeURIComponent(item.taskId)}`,
    });
    if (p?.prUrl && artifacts.length < OPERATOR_ACTIVITY_MAX_ITEMS) {
      artifacts.push({
        id: `artifact:receipt:${item.taskId}`,
        kind: "artifact",
        summary: `Authoritative change receipt for ${item.taskId}`,
        source: "github:pull-request",
        observedAt,
        freshness,
        taskId: item.taskId,
        ...(task?.repo ? { repository: task.repo } : {}),
        href: p.prUrl,
      });
    }
  }
  return artifacts.slice(0, OPERATOR_ACTIVITY_MAX_ITEMS);
}

export function buildOperatorActivityProjection(input: OperatorActivityProjectionInput): OperatorActivityEnvelope {
  const now = input.now?.() ?? Date.now();
  const observedAt = new Date(now).toISOString();
  const source = input.source ?? "rmd:/v1/operator-activity";
  if (input.ledgerLines.present === false) {
    return { version: OPERATOR_ACTIVITY_CONTRACT_VERSION, state: "unavailable", source, observedAt, reason: "ledger-unavailable", detail: "The operator activity ledger was not present." };
  }
  const activities = activityRows(input.ledgerLines, observedAt);
  const freshness: OperatorActivityFreshness = input.githubReadFailed ? "unknown" : "verified";
  const workstreams = workstreamRows(input.plan, input.projection, input.frontierLedgerLines ?? input.ledgerLines, observedAt, input.githubReadFailed === true, input.githubFailureReason);
  const artifacts = artifactRows(input.plan, input.projection, workstreams, observedAt, freshness);
  const shownWorkstreams = workstreams.slice(0, OPERATOR_ACTIVITY_PLAN_KIND_MAX_ITEMS);
  const shownArtifacts = artifacts.slice(0, OPERATOR_ACTIVITY_PLAN_KIND_MAX_ITEMS);
  const shownActivities = activities.slice(0, OPERATOR_ACTIVITY_MAX_ITEMS - shownWorkstreams.length - shownArtifacts.length);
  const truncatedKinds: OperatorActivityItemKind[] = [];
  if (workstreams.length > shownWorkstreams.length) truncatedKinds.push("workstream");
  if (artifacts.length > shownArtifacts.length) truncatedKinds.push("artifact");
  if (activities.length > shownActivities.length) truncatedKinds.push("activity");
  const items = [...shownWorkstreams, ...shownArtifacts, ...shownActivities];
  const latest = activities[0]?.observedAt ?? observedAt;
  return {
    version: OPERATOR_ACTIVITY_CONTRACT_VERSION,
    state: input.githubReadFailed ? "unknown" : "verified",
    source,
    observedAt,
    cursor: latest,
    items,
    truncated: truncatedKinds.length > 0,
    ...(truncatedKinds.length > 0 ? { truncatedKinds } : {}),
    ...(input.githubReadFailed ? { reason: input.githubFailureReason ?? "status-source-unavailable" } : {}),
  };
}

/**
 * GET /v1/operator-activity — read-only, bounded, single-pass composition of the ledger, the
 * already-derived plan projection, the dispatcher-owned frontier, and authoritative evidence links.
 * No row triggers its own GitHub or filesystem read, and unavailable status never becomes a healthy
 * empty workstream.
 */
export function buildOperatorActivityRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route {
  const rotations = createLedgerRotationMemo(operatorActivityCandidates, OPERATOR_ACTIVITY_ROTATION_DIGEST);
  return {
    method: "GET",
    path: "/v1/operator-activity",
    scope: "read",
    handler: async (_req, res) => {
      // ledger-read-intent: live — the frontier and projection read what /v1/plan/view reads; the activities add the archives.
      const liveLedger = readLedgerLines(deps.ledgerPath);
      if (!liveLedger.present) {
        sendJson(res, 200, {
          version: OPERATOR_ACTIVITY_CONTRACT_VERSION,
          state: "unavailable",
          source: "rmd:/v1/operator-activity",
          observedAt: new Date().toISOString(),
          reason: "ledger-unavailable",
          detail: "The operator activity ledger was not present.",
        } satisfies OperatorActivityEnvelope);
        return;
      }
      try {
        const plan = consolePanelPlan(deps, readPanelPlan(deps, readPlanSnapshot));
        const activities = await newestActivityRows(deps.ledgerPath, liveLedger, rotations);
        const projection = projectPlan(plan, {
          ledgerPath: deps.ledgerPath,
          github: deps.statusGithub,
          readLedger: () => liveLedger,
          writeCreditStore: SERVE_KEEPS_CREDITS_IN_MEMORY,
        });
        sendJson(res, 200, buildOperatorActivityProjection({
          plan,
          projection,
          ledgerLines: activities,
          frontierLedgerLines: liveLedger,
          githubReadFailed: deps.statusGithub.readFailed?.() === true,
          githubFailureReason: deps.statusGithub.readFailureReason?.(),
        }));
      } catch (error) {
        sendJson(res, 503, {
          version: OPERATOR_ACTIVITY_CONTRACT_VERSION,
          state: "unavailable",
          source: "rmd:/v1/operator-activity",
          observedAt: new Date().toISOString(),
          reason: "projection-unavailable",
          detail: error instanceof Error ? error.message.slice(0, 240) : "The operator activity projection was unavailable.",
        } satisfies OperatorActivityEnvelope);
      }
    },
  };
}

// ── Product-level incident identity and lifecycle (W1-T3854) ───────────────
//
// A follow-up to the activity projection above, not a second feed and not a replacement for the
// transport-specific dedup arms (cost anomalies, escalations, reviews, proposals) nor for the SRE
// lane's own filing/fix state machine in incident-lifecycle.ts. It answers one question: which
// observations are the SAME failure, so the operator reads one card while the ledger keeps every
// row. Grouping only ever hides duplicate CARDS: every observation stays on its group.

export const INCIDENT_IDENTITY_VERSION = "incident-identity-v1" as const;

export type IncidentLifecycleState = "new" | "active" | "resolved" | "regressed" | "snoozed" | "unmeasurable";

/** The named causal discriminator: the field that says WHY two failures are one. Exactly one value groups. */
export type IncidentDiscriminator = { name: string; values: ReadonlyArray<string> };

export type IncidentObservation = {
  /** The evidence row's own id — never rewritten or dropped. */
  id: string;
  observedAt: string;
  instance?: string;
  repository?: string;
  failureClass?: string;
  /** Task or operation scope. */
  scope?: string;
  /** Source revision/release the observation was made at. Carried, but NOT part of the key (see below). */
  release?: string;
  discriminator?: IncidentDiscriminator;
  /** Display only: a title is never an identity input. */
  title?: string;
};

export type IncidentUngroupableReason =
  | "discriminator-unavailable"
  | "discriminator-ambiguous"
  | "failure-class-unavailable"
  | "scope-unavailable"
  | "observed-at-unavailable";

export type IncidentIdentity =
  | {
      version: typeof INCIDENT_IDENTITY_VERSION;
      grouped: true;
      key: string;
      parts: { instance: string; failureClass: string; scope: string; discriminator: { name: string; value: string } };
    }
  | { version: typeof INCIDENT_IDENTITY_VERSION; grouped: false; key: string; reason: IncidentUngroupableReason };

function incidentField(value: unknown, max = 200): string | undefined {
  return boundedActivityText(value, max);
}

/**
 * Identity uses bounded semantic fields (instance/repository, failure class, scope, discriminator), never title.
 * Missing or ambiguous input yields an UNGROUPABLE identity keyed by observation id, keeping its own card.
 * Release is excluded so a resolved incident can regress in a newer release; regression reads release from the
 * observation and resolution instead.
 */
export function incidentIdentity(observation: IncidentObservation): IncidentIdentity {
  const own = `ungroupable:${observation.id}`;
  const ungroupable = (reason: IncidentUngroupableReason): IncidentIdentity => ({ version: INCIDENT_IDENTITY_VERSION, grouped: false, key: own, reason });
  if (activityTimestamp(observation.observedAt) === undefined) return ungroupable("observed-at-unavailable");
  const failureClass = incidentField(observation.failureClass);
  if (!failureClass) return ungroupable("failure-class-unavailable");
  const scope = incidentField(observation.scope, 160);
  if (!scope) return ungroupable("scope-unavailable");
  const name = incidentField(observation.discriminator?.name, 80);
  const values = (observation.discriminator?.values ?? []).map((v) => incidentField(v, 200)).filter((v): v is string => v !== undefined);
  if (!name || values.length === 0) return ungroupable("discriminator-unavailable");
  if (new Set(values).size > 1) return ungroupable("discriminator-ambiguous");
  const instance = incidentField(observation.instance) ?? incidentField(observation.repository) ?? "local";
  const parts = { instance, failureClass, scope, discriminator: { name, value: values[0]! } };
  const digest = createHash("sha256").update(JSON.stringify([INCIDENT_IDENTITY_VERSION, instance, failureClass, scope, name, values[0]])).digest("hex").slice(0, 16);
  return { version: INCIDENT_IDENTITY_VERSION, grouped: true, key: `incident:v1:${digest}`, parts };
}

/** A ledger row as an incident observation: only a failing row that NAMES its class and cause is groupable. */
export function incidentObservationFromLedgerRow(row: Record<string, unknown>, index: number): IncidentObservation | undefined {
  const failureClass = incidentField(row.failure_class);
  const observedAt = activityTimestamp(row.ts);
  if (!failureClass || !observedAt) return undefined;
  const cause = incidentField(row.cause_key);
  const repository = activityRepository(row);
  const release = incidentField(row.release) ?? incidentField(row.head_sha);
  const scope = activityTaskId(row);
  const step = incidentField(row.step, 120);
  return {
    id: incidentField(row.id, 160) ?? incidentField(row.event_id, 160) ?? `ledger:${index}:${step ?? "event"}:${observedAt}`,
    observedAt,
    failureClass,
    ...(repository ? { repository } : {}),
    ...(scope ? { scope } : {}),
    ...(release ? { release } : {}),
    ...(cause ? { discriminator: { name: "cause_key", values: [cause] } } : {}),
    ...(step ? { title: step } : {}),
  };
}

export type IncidentGroup = {
  identity: IncidentIdentity;
  key: string;
  /** EVERY observation of this group, oldest first — grouping never deletes or rewrites evidence. */
  observations: ReadonlyArray<IncidentObservation>;
  count: number;
  firstObservedAt: string;
  lastObservedAt: string;
};

/**
 * Collapse observations into one group per identity. Ungroupable observations each stay a group of one.
 * Total: the groups' observations are exactly the input, so no card count can lose an evidence row.
 */
export function groupIncidentObservations(observations: ReadonlyArray<IncidentObservation>): IncidentGroup[] {
  const byKey = new Map<string, { identity: IncidentIdentity; rows: IncidentObservation[] }>();
  observations.forEach((observation, index) => {
    const identity = incidentIdentity(observation);
    // An ungroupable id may repeat across rows; the position keeps those cards separate too.
    const key = identity.grouped ? identity.key : `${identity.key}#${index}`;
    const entry = byKey.get(key);
    if (entry) entry.rows.push(observation);
    else byKey.set(key, { identity, rows: [observation] });
  });
  return [...byKey.entries()].map(([key, { identity, rows }]) => {
    const sorted = rows.slice().sort((a, b) => (Date.parse(a.observedAt) || 0) - (Date.parse(b.observedAt) || 0));
    return {
      identity,
      key,
      observations: sorted,
      count: sorted.length,
      firstObservedAt: sorted[0]!.observedAt,
      lastObservedAt: sorted[sorted.length - 1]!.observedAt,
    };
  });
}

/** What shipped the fix: a resolution that cites nothing is not honoured. */
export type IncidentResolutionRef = { kind: "commit" | "pr" | "receipt"; ref: string };

export type IncidentResolution = {
  cites?: IncidentResolutionRef;
  resolvedAt: string;
  release?: string;
  /** Observations the resolver already saw: replaying one of these never reopens the incident. */
  coveredObservationIds?: ReadonlyArray<string>;
};

/** At least one trigger is required; a snooze with none is rejected rather than lasting forever. */
export type IncidentSnooze = {
  snoozedAt: string;
  /** Time trigger: visible again once `now` reaches this instant. */
  until?: string;
  /** Free-text condition; the caller's evaluator reports it in `conditionMet`. */
  condition?: string;
  conditionMet?: boolean;
  /** New-activity trigger: an observation newer than `snoozedAt` makes it visible again. */
  reopenOnNewActivity?: boolean;
};

export type IncidentLifecycleRecord = {
  key: string;
  acknowledgedAt?: string;
  resolution?: IncidentResolution;
  snooze?: IncidentSnooze;
};

export type IncidentProjection = {
  version: typeof INCIDENT_IDENTITY_VERSION;
  key: string;
  state: IncidentLifecycleState;
  reason: string;
  /** False only while a valid snooze is holding the card back; the record is preserved either way. */
  visible: boolean;
  group: IncidentGroup;
  /** The observation that reopened a resolved incident, when it regressed. */
  regressedBy?: string;
  regressedInRelease?: string;
};

function incidentMs(value: string | undefined): number | undefined {
  const iso = activityTimestamp(value);
  return iso === undefined ? undefined : Date.parse(iso);
}

/** Project one group's lifecycle state from its observations and the operator's record. Pure; reads `now` once. */
export function projectIncidentLifecycle(group: IncidentGroup, record: IncidentLifecycleRecord | undefined, now: number): IncidentProjection {
  const base = (state: IncidentLifecycleState, reason: string, extra: Partial<IncidentProjection> = {}): IncidentProjection =>
    ({ version: INCIDENT_IDENTITY_VERSION, key: group.key, state, reason, visible: state !== "snoozed", group, ...extra });
  if (!group.identity.grouped) return base("unmeasurable", `ungroupable: ${group.identity.reason}`);
  const own = record && record.key === group.key ? record : undefined;
  const resolution = own?.resolution;
  if (resolution) {
    const resolvedMs = incidentMs(resolution.resolvedAt);
    if (!resolution.cites || !incidentField(resolution.cites.ref)) return base("unmeasurable", "resolution-uncited");
    if (resolvedMs === undefined) return base("unmeasurable", "resolution-time-unavailable");
    const covered = new Set(resolution.coveredObservationIds ?? []);
    const newer = group.observations.find((o) => !covered.has(o.id) && (incidentMs(o.observedAt) ?? -Infinity) > resolvedMs);
    if (newer) return base("regressed", "newer-event-than-resolution", { regressedBy: newer.id, ...(newer.release ? { regressedInRelease: newer.release } : {}) });
    return base("resolved", `resolved-by-${resolution.cites.kind}:${resolution.cites.ref}`);
  }
  const snooze = own?.snooze;
  const snoozeMs = incidentMs(snooze?.snoozedAt);
  const untilMs = incidentMs(snooze?.until);
  const hasTrigger = snooze !== undefined && (untilMs !== undefined || incidentField(snooze.condition) !== undefined || snooze.reopenOnNewActivity === true);
  const open = own?.acknowledgedAt !== undefined ? base("active", "acknowledged") : base("new", "no-lifecycle-record");
  if (snooze === undefined) return open;
  if (!hasTrigger || snoozeMs === undefined) return { ...open, reason: `${open.reason}; snooze-rejected: ${hasTrigger ? "snoozed-at-unavailable" : "no-trigger"}` };
  if (untilMs !== undefined && now >= untilMs) return base("active", "snooze-expired");
  if (snooze.conditionMet === true) return base("active", "snooze-condition-met");
  if (snooze.reopenOnNewActivity === true && group.observations.some((o) => (incidentMs(o.observedAt) ?? -Infinity) > snoozeMs)) {
    return base("active", "snooze-new-activity");
  }
  return base("snoozed", "snooze-trigger-pending");
}

/** Ledger rows -> grouped, lifecycle-projected incidents, newest activity first. Ungroupable rows stay visible. */
export function projectOperatorActivityIncidents(
  ledgerLines: ReadonlyArray<Record<string, unknown>>,
  records: ReadonlyArray<IncidentLifecycleRecord>,
  now: number,
): IncidentProjection[] {
  const observations: IncidentObservation[] = [];
  ledgerLines.forEach((row, index) => {
    const observation = incidentObservationFromLedgerRow(row, index);
    if (observation) observations.push(observation);
  });
  const byKey = new Map(records.map((r) => [r.key, r] as const));
  return groupIncidentObservations(observations)
    .map((group) => projectIncidentLifecycle(group, byKey.get(group.key), now))
    .sort((a, b) => (Date.parse(b.group.lastObservedAt) || 0) - (Date.parse(a.group.lastObservedAt) || 0));
}

// ── Per-section filed/merged counts (W1-T376) ──────────────────────────────────────────────
//
// plan_refs is polymorphic — a ref is one of five kinds; only the section-shaped ones resolve
// to a heading, the rest contribute nothing, or a task-id ref would fabricate a section.
// `Task` now preserves `plan_refs` for the filing-risk identity boundary. `readPlanRefs` remains an
// independent, exported rendering helper over `planPath`; changing that API is not part of the pin
// repair. It re-parses the same local files {@link loadPlan} reads — never a new GitHub call.

/** `id -> plan_refs` for every task in `planPath`, a narrow second parse retained for this exported
 *  path-based API. A file that fails to read or parse is skipped, never thrown — a rendering aid
 *  over the load-bearing validation {@link loadPlan} already did. */
export function readPlanRefs(planPath: string): Map<string, string[]> {
  const refs = new Map<string, string[]>();
  const ingest = (text: string) => {
    let raw: unknown;
    try {
      raw = parseYaml(text);
    } catch {
      return;
    }
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      if (typeof entry !== "object" || entry === null) continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.id !== "string" || !Array.isArray(e.plan_refs)) continue;
      refs.set(
        e.id,
        (e.plan_refs as unknown[]).filter((r): r is string => typeof r === "string"),
      );
    }
  };
  try {
    ingest(readFileSync(planPath, "utf8"));
  } catch {
    return refs;
  }
  const shardDir = join(dirname(planPath), "tasks.d");
  let shardFiles: string[];
  try {
    shardFiles = readdirSync(shardDir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));
  } catch {
    shardFiles = [];
  }
  for (const file of shardFiles) {
    try {
      ingest(readFileSync(join(shardDir, file), "utf8"));
    } catch {
      // best-effort, per this function's own header -- loadPlan() already validated these files loudly.
    }
  }
  return refs;
}

type PlanRefKind = "section" | "task-id" | "retro-proposal" | "workstream" | "unrecognized";

/** Classify one `plan_refs` entry into the five kinds design note (i) documents. Only
 *  `"section"` carries a `token` -- the ref text with its `§`/`MASTER-PLAN#` prefix stripped --
 *  for {@link resolveSectionHeading} to join against the source document's derived headings. */
function classifyPlanRef(ref: string): { kind: PlanRefKind; token?: string } {
  if (ref.startsWith("§")) return { kind: "section", token: ref.slice(1) };
  if (ref.startsWith("MASTER-PLAN#")) return { kind: "section", token: ref.slice("MASTER-PLAN#".length) };
  if (/^W\d+-T\d+$/.test(ref)) return { kind: "task-id" };
  if (/^P\d+$/.test(ref)) return { kind: "retro-proposal" };
  if (/^WS-\d+$/.test(ref)) return { kind: "workstream" };
  return { kind: "unrecognized" };
}

/** Resolves a stripped section token ("5C", "7") to its derived plan-index heading, matching the
 *  heading's own leading token (everything before its first `.`) exactly — never a prefix match,
 *  which would let "5" wrongly match "5C. ...". A word-shaped ref (no leading digit) falls back
 *  to a case-insensitive heading-prefix match once the exact pass finds nothing. */
function resolveSectionHeading(token: string, entries: readonly PlanIndexEntry[]): string | undefined {
  for (const e of entries) {
    const m = /^(\S+?)\./.exec(e.heading);
    if (m && m[1] === token) return e.heading;
  }
  const lower = token.toLowerCase();
  for (const e of entries) {
    if (e.heading.toLowerCase().startsWith(lower)) return e.heading;
  }
  return undefined;
}

/** One MASTER-PLAN section's filed/merged breakdown, rendered as a pair, never a percentage — a
 *  percentage would rank a 1-task section above a 74-task one the moment its single task merges. */
export interface PlanSectionCount {
  heading: string;
  filed: number;
  merged: number;
}

/** The last-computed {@link PlanSectionCount}s, the per-section counterpart of {@link
 *  PlanProgressCache}: a caller passes in {@link computePlanProgress}'s own `unknown` flag rather
 *  than re-deriving it, so sections never attempt a read the whole-plan progress already failed. */
export interface PlanSectionCache {
  last?: PlanSectionCount[];
}

export function createPlanSectionCache(): PlanSectionCache {
  return {};
}

/**
 * Per-section filed/merged counts (W1-T376), off the same `projection` the caller already
 * resolved and gated by `progressUnknown` — a GitHub outage renders the last-known breakdown
 * (or none, on a first-ever outage), never a fabricated zero. Falsifier: a task-id/`Pnn`/`WS-n`
 * ref contributes to no section, and a task resolving to two sections increments both.
 */
export function computePlanSectionCounts(
  plan: Plan,
  projection: Map<string, StatusProjection>,
  planRefs: ReadonlyMap<string, readonly string[]>,
  index: PlanIndex | null,
  progressUnknown: boolean,
  cache: PlanSectionCache,
): PlanSectionCount[] {
  if (progressUnknown) return cache.last ?? [];
  const entries = index?.entries ?? [];
  const counts = new Map<string, { filed: number; merged: number }>();
  for (const task of plan.tasks) {
    const refs = planRefs.get(task.id);
    if (!refs || refs.length === 0) continue;
    const headings = new Set<string>();
    for (const ref of refs) {
      const cls = classifyPlanRef(ref);
      if (cls.kind !== "section") continue;
      const heading = resolveSectionHeading(cls.token!, entries);
      if (heading) headings.add(heading);
    }
    if (headings.size === 0) continue;
    const merged = projection.get(task.id)?.merged ?? false;
    for (const heading of headings) {
      const c = counts.get(heading) ?? { filed: 0, merged: 0 };
      c.filed += 1;
      if (merged) c.merged += 1;
      counts.set(heading, c);
    }
  }
  const sections: PlanSectionCount[] = [];
  for (const e of entries) {
    const c = counts.get(e.heading);
    if (c) sections.push({ heading: e.heading, filed: c.filed, merged: c.merged });
  }
  cache.last = sections;
  return sections;
}

/**
 * GET /v1/plan/view[?frontier=<n>]: read-scoped `progress`, `sections` (W1-T376) and `frontier`
 * from one process snapshot and `projectPlan()` call, like {@link buildDrainPreviewRoute}.
 * Cache per route closure for serve's lifetime; per-request caches would make every read first-ever.
 */
export function buildPlanViewRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route {
  const progressCache = createPlanProgressCache();
  const sectionCache = createPlanSectionCache();
  return {
    method: "GET",
    path: "/v1/plan/view",
    scope: "read",
    handler: (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const rawLimit = url.searchParams.get("frontier");
      const limit = rawLimit !== null ? Number(rawLimit) : DEFAULT_FRONTIER_LIMIT;
      if (!Number.isFinite(limit) || limit <= 0) {
        sendJson(res, 400, { error: "invalid_request", detail: "frontier must be a positive number" });
        return;
      }
      const planSource = deps.readPlanSource?.();
      if (planSource?.state === "unavailable") {
        sendJson(res, 200, { planSource, progress: { unknown: true, unavailableReason: `plan_source_unavailable: ${planSource.failure.reason}` }, sections: [], frontier: [] });
        return;
      }
      const plan = consolePanelPlan(deps, readPanelPlan(deps, readPlanSnapshot));
      const projection = projectPlan(plan, { ledgerPath: deps.ledgerPath, github: deps.statusGithub, writeCreditStore: SERVE_KEEPS_CREDITS_IN_MEMORY });
      const isMerged: MergedSet = (id) => projection.get(id)?.merged ?? false;
      const progress = computePlanProgress(plan, projection, deps.statusGithub, progressCache);
      const planRefs = planRefsFromSnapshot(plan);
      const planIndex = loadPlanIndex(resolveRepoLayout(deps.root).masterPlan);
      const sections = computePlanSectionCounts(plan, projection, planRefs, planIndex, progress.unknown, sectionCache);
      const ledgerLines = readLedgerLines(deps.ledgerPath);
      const frontier = buildPlanFrontier(plan, isMerged, limit, ledgerLines, undefined, (id) =>
        projection.get(id)?.indeterminate === true);
      sendJson(res, 200, withPlanSource(deps, { progress, sections, frontier }));
    },
  };
}

// ── GET /v1/inbox — W1-T110's READY ratification proposals (NEEDS ME section) ──────────────

/** Best-effort read; a missing/unreadable file is `undefined` — an inbox with no registry yet is the normal pre-population state (mirrors inbox.ts's own `parseProposalRegistry(undefined) -> []`). */
function readFileIfExists(path: string): string | undefined {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

/** One task the drafted fragment would file — id + title, so a ready card shows what would
 *  actually be filed rather than an opaque proposal id (W1-T193): a known change, never a token. */
export interface InboxDraftedTask {
  id: string;
  title: string;
}

/** One READY-to-ratify proposal, as the panel renders it — the drafted task ids/titles ride
 *  along (never just the proposal id), so the operator sees exactly what APPROVE would file. */
export interface InboxReadyItem extends InboxSender {
  proposalId: string;
  summary: string;
  /** W1-T4087: the item's plain-language message; `summary` stays as the raw Details. */
  plain: ServedPlainInboxMessage;
  /** W1-T8950: an operator item's current recommended decision, with its route; absent when it has none. */
  recommendation?: ServedRecommendation;
  /** The line an approval would record, served as a preview: "on approval", never "RATIFIED <date>" (W1-T13694). */
  stampLine?: string;
  draftedTasks: InboxDraftedTask[];
  /** W1-T10077: set when an operator's decline lapsed because the state it was given on changed; says what changed. */
  reopenedBecause?: string;
  /** W1-T13861: a skill draft's held-out eval state, the same line `rmd inbox` prints under its READY entry. */
  skillEvalStatus?: string;
}

/** One proposal currently mid-draft (W1-T193): an Architect worker is running for it right now.
 *  `spawnedAt` lets a card render something during this legitimately multi-minute window,
 *  rather than looking broken (the liveness bar W1-T156 set). */
export interface InboxDraftingItem extends InboxSender {
  proposalId: string;
  summary: string;
  /** W1-T4087: the item's plain-language message; `summary` stays as the raw Details. */
  plain: ServedPlainInboxMessage;
  /** W1-T8950: an operator item's current recommended decision, with its route; absent when it has none. */
  recommendation?: ServedRecommendation;
  spawnedAt: string;
}

/**
 * W1-T3408: declined proposals carry the refusal reason verbatim, including reasoning later
 * disproved. Keep a separate array from `notReady`: declined is not work in progress.
 * Restore, reframe and thread replies remain available.
 */
export interface InboxDeclinedItem extends InboxSender {
  proposalId: string;
  summary: string;
  /** W1-T4087: the item's plain-language message; `summary` stays as the raw Details. */
  plain: ServedPlainInboxMessage;
  /** W1-T8950: an operator item's current recommended decision, with its route; absent when it has none. */
  recommendation?: ServedRecommendation;
  /** The reason the latest `panel.proposal_declined` row recorded, verbatim. */
  reason: string;
}

/** One not-ready proposal, as GET /v1/inbox renders it (W1-T2604). `reasons` is the exact {@link
 *  PredicateFailure}[] `classifyProposal` computed, never a bare string, so an operator sees why
 *  without attempting an approve. A separate array from `ready`/`drafting`: presence here implies
 *  no affordance, so it never reintroduces the approval fatigue the ready-only list cured. */
export interface InboxNotReadyItem extends InboxSender {
  retirement?: InboxClassification["retirement"];
  needsTriageReason?: string;
  proposalId: string;
  summary: string;
  /** W1-T4087: the item's plain-language message; `summary` stays as the raw Details. */
  plain: ServedPlainInboxMessage;
  /** W1-T8950: an operator item's current recommended decision, with its route; absent when it has none. */
  recommendation?: ServedRecommendation;
  reasons: PredicateFailure[];
  /** W1-T10077: set when an operator's decline lapsed because the state it was given on changed; says what changed. */
  reopenedBecause?: string;
  state?: "not_ready" | "deferred_with_trigger";
  trigger?: InboxClassification["trigger"];
  resolution?: { method: "POST"; path: "/v1/inbox/reframe"; fields: { proposalId: string } };
}

/** W1-T8831: an item the operator set aside, as the archived and snoozed sections list it: its own lane's fields, the lane it came from, and its marks. */
export type InboxSetAsideItem = (InboxReadyItem | InboxDraftingItem | InboxNotReadyItem | InboxDeclinedItem) & {
  lane: "ready" | "drafting" | "notReady" | "declined";
  archivedAt?: string;
  snoozedUntil?: string;
  keptAt?: string;
};

/** W1-T4086: one fleet-owned proposal in `GET /v1/inbox`'s `fleet` list, with the lane it sits in. */
export interface InboxFleetItem extends InboxSender {
  proposalId: string;
  summary: string;
  /** W1-T4087: the item's plain-language message; `summary` stays as the raw Details. */
  plain: ServedPlainInboxMessage;
  lane: "ready" | "drafting" | "notReady" | "declined";
  /** W1-T4089: the fleet lane's latest decision, when it has made one. */
  decision?: FleetLaneDecision;
  reason?: string;
  keptChanged?: string;
}

/** The drafted fragment's task ids + titles. A ready fragment already passed classifyProposal's
 *  own parse+lint checks, so this re-parse is expected to always succeed — the catch is
 *  defense-in-depth, exported so that branch stays directly unit-testable. */
export function draftedTaskSummaries(fragmentYaml: string, proposalId: string): InboxDraftedTask[] {
  try {
    return parseTasksFromYaml(fragmentYaml, `inbox draft ${proposalId}`).map((t) => ({ id: t.id, title: t.title }));
  } catch (e) {
    if (!(e instanceof PlanError)) throw e;
    return [];
  }
}

/** What every /v1/inbox* route reads off one classification pass. Shared, never copied, by the memo below:
 *  callers treat every array and object in it as READ-ONLY. */
export interface ClassifiedInbox {
  plan: Plan;
  registryPath: string;
  proposals: Proposal[];
  classifications: InboxClassification[];
  ledgerLines: LedgerLines;
  projection: Map<string, StatusProjection>;
  attentionEvidence?: InboxAttentionEvidence;
  /** Every decline and restore receipt this pass read, when its archive read was complete: what the slow lane stores. */
  verdictReceipts?: readonly VerdictReceipt[];
}

function statStamp(path: string): string | undefined {
  try {
    const s = statSync(path, { throwIfNoEntry: false });
    return s === undefined ? undefined : `${s.size}:${s.mtimeMs}:${s.ino}`;
  } catch (e) {
    // An unstattable input is read by readFileIfExists as absent too, so a stable stamp naming the failure is exact:
    // two passes that both fail to read it both classify it as absent.
    return `unreadable:${(e as NodeJS.ErrnoException).code ?? "unknown"}`;
  }
}

function listDirOrUndefined(path: string): string[] | undefined {
  try {
    return readdirSync(path).sort();
  } catch (_err) {
    // No shard directory is a plan made of tasks.yaml alone; loadPlan tolerates it the same way.
    return undefined;
  }
}

/** Where the five inbox state files live, derived once so the reader and the memo's stamps never disagree. */
function inboxInputPaths(deps: PanelGraphDeps): { registryPath: string; draftsPath: string; inflightPath: string; adoptionPath: string;
  attemptsPath: string } {
  const stateDir = join(deps.inboxRoot, "state");
  return {
    registryPath: join(stateDir, "inbox-proposals.json"),
    draftsPath: join(stateDir, "inbox-drafts.json"),
    inflightPath: join(stateDir, "inbox-draft-inflight.json"),
    adoptionPath: adoptionLatestPath(stateDir),
    attemptsPath: join(stateDir, "inbox-draft-attempts.json"),
  };
}

function inboxProposalReader(deps: PanelGraphDeps): () => Proposal[] {
  let proposals: Proposal[] | undefined;
  return () => proposals ??= parseProposalRegistry(readFileIfExists(inboxInputPaths(deps).registryPath));
}

type InboxMemoEntry = Pick<InboxFingerprint, "key" | "writeKey" | "plan" | "planKey" | "readPlanSnapshot"> & {
  result: ClassifiedInbox;
  /** Epoch millis when the pass that made `result` completed. */
  at: number;
};

/** Per-deps classifier state. A WeakMap keyed by the deps object holds ONE memo entry per deps (the gateway builds
 *  one), so it cannot grow with requests and goes when its routes go. */
interface InboxClassifyState {
  grep: AnchorGrepCache;
  fragments: FragmentMemo;
  /** The last ledger read, reused while the ledger's stamp is unchanged. */
  ledger?: { path: string; incremental: boolean; read?: () => LedgerLines; stamp: string | null; receiptsKey?: string; lines: LedgerLines; verdictDigest: string };
  last?: InboxMemoEntry;
  generation?: object;
  /** A sliced refresh in progress, so a second caller with the same inputs awaits it instead of starting another. */
  pending?: { key: string; plan: Plan; generation: object; promise: Promise<ClassifiedInbox> };
}
const inboxClassifyStates = new WeakMap<PanelGraphDeps, InboxClassifyState>();

function inboxClassifyState(deps: PanelGraphDeps): InboxClassifyState {
  let state = inboxClassifyStates.get(deps);
  if (state === undefined) {
    // W1-T13302: carry answers across main commits; an injected grep keeps the plain per-sha cache.
    state = { grep: createAnchorGrepCache(deps.inboxGrepAnchor === undefined ? gitAnchorChangedFiles(deps.root) : undefined), fragments: createFragmentMemo() };
    inboxClassifyStates.set(deps, state);
  }
  return state;
}

/** The anchor-grep predicate one pass hands every proposal: answered per main commit from the deps' cache. */
function anchorGrepFor(deps: PanelGraphDeps, sha: string | undefined, warmFailures?: ReadonlyMap<string, unknown>, answers?: ReadonlyMap<string, boolean>): (anchor: EvidenceAnchor) => boolean {
  const grep = deps.inboxGrepAnchor ?? gitGrepAnchorTrue;
  const cache = inboxClassifyState(deps).grep;
  const cached = (anchor: EvidenceAnchor): boolean => cachedAnchorGrep(cache, sha, anchor, (ref, a) => grep(deps.root, ref, a));
  // A warmed pass rethrows a failed warm grep where the sync grep would have thrown; every other key is a cache hit.
  return warmFailures === undefined || deps.inboxGrepAnchor !== undefined ? cached
    : (anchor) => warmedAnchorGrep(cache, sha, warmFailures, anchor,
      (_ref, a) => answers!.get(JSON.stringify([a.pattern, a.path ?? null]))!);
}

/** Warm async answers for this pass, including cache overflow and an unresolved main ref. */
async function warmInboxAnchors(deps: PanelGraphDeps, sha: string | undefined, proposals: readonly Proposal[], failures: Map<string, unknown>, answers: Map<string, boolean>): Promise<void> {
  if (deps.inboxGrepAnchor !== undefined) return;
  const cache = sha === undefined ? createAnchorGrepCache() : inboxClassifyState(deps).grep;
  // Snapshot hits before awaiting: a concurrent refresh may warm this shared cache for a newer sha.
  if (cache.sha === sha) for (const [key, answer] of cache.results) answers.set(key, answer);
  const warmed = await warmAnchorGrepCache(cache, sha ?? "origin/main", proposals.flatMap((p) => p.evidenceAnchors),
    async (ref, anchor) => {
      const answer = await gitGrepAnchorTrueAsync(deps.root, ref, anchor);
      answers.set(JSON.stringify([anchor.pattern, anchor.path ?? null]), answer);
      return answer;
    });
  for (const [key, err] of warmed) failures.set(key, err);
  // W1-T13302: answers carried from the last commit were never grepped in this pass; snapshot them too.
  if (cache.sha === (sha ?? "origin/main")) for (const [key, answer] of cache.results) if (!answers.has(key)) answers.set(key, answer);
}

/** One pass's inputs, read, with the per-proposal step still to run — so the same pass can run whole or in slices. */
interface InboxPass {
  registryPath: string;
  proposals: Proposal[];
  ledgerLines: LedgerLines;
  classifyOne: (proposal: Proposal, lapseDeclines?: boolean) => InboxClassification;
}

/**
 * Read one pass's inputs over an already-loaded plan, projection and ledger. The registry-wide open-id set and the
 * ledger's ratify/decline verdicts are built ONCE per pass here (W1-T4261) — both were rebuilt per proposal, the
 * first by copying the whole id set for each one.
 */
function prepareInboxPass(
  deps: PanelGraphDeps,
  proposals: Proposal[],
  plan: Plan,
  projection: Map<string, StatusProjection>,
  ledgerLines: LedgerLines,
  grepAnchorTrue: (anchor: EvidenceAnchor) => boolean,
  boardReferents: ReturnType<typeof inboxBoardReferents>,
  archiveReleases: ReadonlyMap<string, string> = new Map(),
  verdictReceipts: readonly VerdictReceipt[] = readVerdictReceipts(join(deps.inboxRoot, "state")),
  // Public declines keep their projection rule; ops flags are supplied only by Inbox read passes.
  lapsePlan: Plan = plan,
  opsDeclineFlags: ReadonlyMap<string, boolean> = new Map(),
): InboxPass {
  const { registryPath, draftsPath, inflightPath, adoptionPath, attemptsPath } = inboxInputPaths(deps);
  const drafts: DraftCache = parseDraftCache(readFileIfExists(draftsPath));
  const inflight = parseDraftInFlightCache(readFileIfExists(inflightPath));
  const attempts = parseDraftAttemptCache(readFileIfExists(attemptsPath));
  // `?? false` is dead code on a present entry, not an absent-as-unmerged conflation (W1-T510):
  // `projection` derives one entry per `plan.tasks`, the same `plan` this projection comes from.
  const isMerged: MergedResolver = (t) => projection.get(t.id)?.merged ?? false;
  const depsUnobservable = (taskId: string): GhFailureReason | undefined => {
    const p = projection.get(taskId);
    return p?.indeterminate ? (p.unavailableReason ?? "unknown") : undefined;
  };
  const allIds = new Set(proposals.map((p) => p.id));
  // W1-T190: the console must never offer the ratify affordance on a proposal the
  // ledger already carries `ratify.approved` for, even when the registry entry itself
  // still looks READY (a drifted write) — re-derived from the ledger on every pass,
  // never trusted from the registry's own state.
  const verdicts = proposalVerdictsWithReceipts(ledgerLines, verdictReceipts);
  const releasedHumanTasks = releasedHumanTaskIds(ledgerLines);
  // W1-T3518: the last adoption scan's own output. Same posture as the ledger read — read
  // ONCE per pass here, re-derived every pass that recomputes.
  const adoptionLatest = readAdoptionLatest(adoptionPath);
  const lifecycleScope = deps.inboxSourceIdentity ?? deps.inboxAuditScope;
  const lifecycle = readInboxGardenerStore(join(deps.inboxRoot, "state"), lifecycleScope && { ...lifecycleScope, root: deps.inboxRoot });
  const lifecycleThreads = lifecycle.state === "absent" ? undefined : readAllThreads({ threadStorePath: inboxThreadStorePath(deps.inboxRoot) });
  const fragmentMemo = inboxClassifyState(deps).fragments;
  beginFragmentPass(fragmentMemo);

  // W1-T10077: the newest receipt per proposal, built once and only when a verify-human decline is looked at.
  let newestReceipts: Map<string, VerdictReceipt> | undefined;
  const newestReceiptOf = (proposalId: string): VerdictReceipt | undefined => {
    if (newestReceipts === undefined) {
      newestReceipts = new Map();
      for (const r of mergeVerdictReceipts(verdictReceipts, ledgerLines.flatMap((row) => verdictReceiptOf(row) ?? []))) newestReceipts.set(r.task_id, r);
    }
    return newestReceipts.get(proposalId);
  };
  const classifyOne = (proposal: Proposal, lapseDeclines = true): InboxClassification => {
    const classified = classifyWith(proposal, verdicts.isDeclined);
    if (!lapseDeclines) return classified;
    const declinedTask = classified.state === "declined" ? /^verify-human:([A-Za-z0-9-]+)$/.exec(proposal.id)?.[1] : undefined;
    const receipt = declinedTask ? newestReceiptOf(proposal.id) : undefined;
    const task = declinedTask ? lapsePlan.byId.get(declinedTask)
      ?? (opsDeclineFlags.has(declinedTask) ? plan.byId.get(declinedTask) : undefined) : undefined;
    if (!receipt || receipt.step !== "panel.proposal_declined" || !task) return classified;
    const deps = task.depends_on ?? [];
    const depsAllMerged = opsDeclineFlags.get(task.id)
      ?? deps.every((d) => { const t = lapsePlan.byId.get(d); return t !== undefined && isMerged(t); });
    const lapse = declineLapse(receipt, currentDeclineState(receipt.observed_state, depsAllMerged), deps);
    // Classified as it would have been before the decline, with the reason it came back.
    return lapse ? { ...classifyWith(proposal, () => undefined), reopenedBecause: lapse.because } as InboxClassification : classified;
  };
  const classifyWith = (proposal: Proposal, isDeclined: (id: string) => string | undefined): InboxClassification => {
    const classification = withSettledDraftFailure(classifyProposal(proposal, drafts[proposal.id], {
      retirement: p => lifecycle.state !== "absent" && (!lifecycleScope || lifecycleThreads?.status !== "ok")
        ? { unknown: "owned lifecycle or current operator thread evidence unavailable" }
        : inboxRetirementFor(lifecycle, p, inboxOperatorIntent(lifecycleThreads?.status === "ok" ? lifecycleThreads.threads.get(inboxThreadId(p.id)) ?? [] : [])),
      plan,
      isMerged,
      boardReferents,
      depsUnobservable,
      grepAnchorTrue,
      // Every OTHER registry id: one shared set behind a view that excludes this proposal.
      openProposalIds: { has: (id) => id !== proposal.id && allIds.has(id) },
      isRatified: verdicts.isRatified,
      isDeclined,
      // A release moves a task into the fleet only if the plan itself allows dispatch. A held
      // task can carry an old machine release row, but that row must not hide its human ask.
      isReleasedHumanTask: (taskId) => plan.byId.get(taskId)?.dispatch_hold !== true &&
        (releasedHumanTasks.has(taskId) || archiveReleases.has(taskId)),
      // W1-T3518: the record is read ONCE per pass above and this predicate closes over it.
      // An absent or unparseable record reads as undefined, so NO proposal retires — the
      // direction a missing measurement must always fail.
      adoptionFindingGone: (id) => adoptionFindingGone(id, adoptionLatest),
      draftSpawnedAt: (id) => inflight[id],
      fragmentMemo,
    }), proposal, attempts);
    const taskId = /^(?:verify-human|machine-judge):([A-Za-z0-9-]+)$/.exec(proposal.id)?.[1];
    const receipt = taskId && !releasedHumanTasks.has(taskId) ? archiveReleases.get(taskId) : undefined;
    return receipt && classification.state === "retired" && classification.retiredReason?.includes("was released to the fleet")
      ? { ...classification, retiredReason: `${classification.retiredReason}; retained ledger receipt: ${receipt}` }
      : classification;
  };
  return { registryPath, proposals, ledgerLines, classifyOne };
}

/** The Inbox's projection and board referents for one plan read. */
export function projectInboxPlan(deps: Pick<PanelGraphDeps, "ledgerPath" | "statusGithub" | "inboxReferentPlan">, plan: Plan,
  ledgerLines?: LedgerLines, readProposals?: () => readonly Proposal[]) {
  let openPrs: readonly PrRef[] | undefined;
  let openBatch: readonly PrRef[] | null | undefined;
  let mergedPrs: PrRef[] | null | undefined;
  const source = deps.statusGithub;
  const github = readProposals && deps.inboxReferentPlan && source.listMergedHeadBranches
    ? { ...source,
      listMergedHeadBranches: () => mergedPrs === undefined ? (mergedPrs = source.listMergedHeadBranches!()) : mergedPrs,
      ...(source.listOpenHeadBranches ? { listOpenHeadBranches: () => {
        if (openBatch === undefined) {
          openBatch = source.listOpenHeadBranches!();
          if (openBatch) openPrs = openBatch;
        }
        return openBatch ? [...openBatch] : null;
      } } : {}) }
    : source;
  const statusDeps = { ledgerPath: deps.ledgerPath, github,
    writeCreditStore: SERVE_KEEPS_CREDITS_IN_MEMORY, ...(ledgerLines === undefined ? {} : { readLedger: () => ledgerLines }) };
  const projection = projectPlan(plan, { ...statusDeps, observeOpenPrCount: rows => { openPrs = rows; } });
  let combined: Plan | undefined | null = null;
  const referentPlan = deps.inboxReferentPlan && ((p: Plan) => combined === null ? (combined = deps.inboxReferentPlan!(p)) : combined);
  const referentDeps = { inboxReferentPlan: referentPlan };
  const boardReferents = withOpsOwnTaskReferents(referentDeps, plan, projection, openPrs, mergedPrs ?? [], statusDeps, readProposals);
  const asks = opsAskTasks(referentDeps, plan, projection, statusDeps, readProposals);
  return { projection, boardReferents, ...asks, lapseReferentPlan: combined ?? undefined };
}

/** The declined ops asks whose dependencies the combined plan holds: the only ones that need merge credit. */
function opsDeclineLapseTasks(plan: Plan, combined: Plan | undefined, proposals: readonly Proposal[],
  ledgerLines: LedgerLines, receipts: readonly VerdictReceipt[]): Plan["tasks"] {
  if (!combined) return [];
  const verdicts = proposalVerdictsWithReceipts(ledgerLines, receipts);
  return proposals.flatMap(proposal => {
    const id = /^verify-human:([A-Za-z0-9-]+)$/.exec(proposal.id)?.[1];
    const task = id && !plan.byId.has(id) && !verdicts.isRatified(proposal.id) && verdicts.isDeclined(proposal.id)
      ? combined.byId.get(id) : undefined;
    return task && (task.depends_on ?? []).every(dep => combined.byId.has(dep)) ? [task] : [];
  });
}

/** Only declined ops asks need the judge's archive-aware dependency flags, never the write verbs. */
function opsDeclineLapseFlags(combined: Plan | undefined, tasks: Plan["tasks"], credited: ReadonlySet<string>): Map<string, boolean> {
  const flags = new Map<string, boolean>();
  if (!combined) return flags;
  for (const task of tasks) flags.set(task.id, (task.depends_on ?? []).every(dep => planTaskLanded(combined.byId.get(dep), credited)));
  return flags;
}

/** The ids the unmerged dependencies of those tasks are asked about. */
const opsDeclineCreditCandidates = (tasks: Plan["tasks"]): Set<string> => new Set(tasks.flatMap(task => task.depends_on ?? []));

/** Add only named ops tasks to the ask plan; retain the public projection. */
function opsAskTasks(deps: Pick<PanelGraphDeps, "inboxReferentPlan">, plan: Plan, projection: Map<string, StatusProjection>,
  statusDeps: Parameters<typeof projectPlan>[1], readProposals?: () => readonly Proposal[]):
  { askPlan: Plan; askProjection: Map<string, StatusProjection> } {
  const unchanged = { askPlan: plan, askProjection: projection };
  const referentPlan = deps.inboxReferentPlan;
  if (!referentPlan || !readProposals) return unchanged;
  const askPlan = askTaskPlan(plan, readProposals(), () => referentPlan(plan));
  if (askPlan === plan) return unchanged;
  const tasks = askPlan.tasks.slice(plan.tasks.length);
  const rows = projectPlan({ tasks, byId: new Map(tasks.map(task => [task.id, task])) }, {
    ...statusDeps, skipTasklessEscalations: true, skipUncreditedBuildWarning: true,
  });
  return { askPlan, askProjection: new Map([...projection, ...rows]) };
}

export { askTaskPlan };

/** Read the catalog only when a classified ask names a task absent from the public plan. */
export async function readAskTaskPlan(plan: Plan, proposals: readonly Proposal[], stateDir: string,
  read: NonNullable<PanelGraphDeps["readInboxCatalog"]> = (pub) => readBoardCatalogs(pub, stateDir),
  judged: readonly Proposal[] = proposals): Promise<Plan> {
  if (missingAskTasks(plan, judged).size === 0) return plan;
  const context = await read(() => plan);
  return askTaskPlan(plan, proposals, () => context?.outcome === "ok" ? context.plan : undefined);
}

/** Ops-only rows can verify their own board referent and stay local to this pass (W1-T12211). */
function withOpsOwnTaskReferents(deps: Pick<PanelGraphDeps, "inboxReferentPlan">, plan: Plan, projection: Map<string, StatusProjection>,
  openBatch: readonly PrRef[] | undefined, mergedPrs: readonly PrRef[], statusDeps: Parameters<typeof projectPlan>[1],
  readProposals?: () => readonly Proposal[]): ReturnType<typeof inboxBoardReferents> {
  const openPrs = openBatch ?? [];
  const referents = inboxBoardReferents(projection, openPrs);
  if (!deps.inboxReferentPlan) return referents;
  const proposals = mergedPrs.length ? readProposals?.() ?? [] : [];
  const mergedKeys = new Set<string>();
  for (const proposal of proposals) {
    const key = proposal.originatingItemId ?? /^board-review:(?:stale|escalation):(.+)$/.exec(proposal.id)?.[1];
    if (key?.startsWith("#") && !referents.states.has(key)) mergedKeys.add(key);
  }
  // A missing state can be a contradiction the public pass rejected. Preserve any public PR evidence.
  if (mergedKeys.size > 0) {
    for (const row of projection.values()) if (row.prNumber !== undefined) mergedKeys.delete(`#${row.prNumber}`);
    for (const pr of openPrs) mergedKeys.delete(`#${pr.number}`);
  }
  const mergedCandidates = mergedKeys.size === 0 ? [] : mergedPrs.filter(pr =>
    pr.state === "MERGED" && Number.isSafeInteger(pr.number) && pr.number > 0 && mergedKeys.has(`#${pr.number}`));
  const combined = openPrs.length || mergedCandidates.length ? deps.inboxReferentPlan(plan) : undefined;
  if (!combined || combined === plan) return referents;
  const openOwners = opsReferentOwners(openPrs, openPrs.filter(pr => referents.states.get(`#${pr.number}`)?.status === "open"), plan, combined);
  const mergedOwners = opsReferentOwners([...mergedPrs, ...openPrs], mergedCandidates, plan, combined);
  const tasks = [...new Set([...openOwners.keys(), ...mergedOwners.keys()])].map(id => combined.byId.get(id)!);
  if (tasks.length === 0) return referents;
  const github = { ...statusDeps.github,
    ...(statusDeps.github.listOpenHeadBranches ? { listOpenHeadBranches: () => openBatch ? [...openBatch] : null } : {}) };
  const rows = projectPlan({ tasks, byId: new Map(tasks.map(task => [task.id, task])) }, {
    ...statusDeps, github, skipTasklessEscalations: true, skipUncreditedBuildWarning: true,
  });
  const states = new Map(referents.states);
  for (const [id, pr] of openOwners) {
    const key = `#${pr.number}`;
    const prior = states.get(key)!;
    const row = rows.get(id);
    const usable = row !== undefined && row.taskId === id && (row.prNumber === undefined || row.prNumber === pr.number)
      && !row.merged && !row.indeterminate && !row.githubUnobservableSince && !row.escalationUnverified
      && (row.prState === undefined || row.prState === "OPEN");
    if (!usable) {
      if (prior.unhandledEscalations !== undefined) states.delete(key);
      continue;
    }
    states.set(key, { status: "open", unhandledEscalations: Math.max(prior.unhandledEscalations ?? 0, row.needsHuman ? 1 : 0) });
  }
  for (const [id, pr] of mergedOwners) {
    const row = rows.get(id);
    if (row?.merged && row.taskId === id && row.prNumber === pr.number && row.prUrl === pr.url && row.prState === "MERGED"
      && !row.indeterminate && !row.githubUnobservableSince) states.set(`#${pr.number}`, { status: "merged" });
  }
  return { kind: "ok", states };
}

function opsReferentOwners(prs: readonly PrRef[], candidates: readonly PrRef[], plan: Plan, combined: Plan): Map<string, PrRef> {
  const owners = new Map<string, PrRef>();
  if (candidates.length === 0) return owners;
  const eligible = new Set(candidates);
  const claimants = new Map<string, number>();
  for (const pr of prs) {
    const ids = new Set(Array.from((pr.body ?? "").matchAll(/^Remudero-Task:\s*(\S+)\s*$/gm), match => match[1]));
    const hasTrailer = ids.size > 0;
    const head = taskIdFromRunBranch(pr.headRefName);
    if (head) ids.add(head);
    for (const id of ids) claimants.set(id, (claimants.get(id) ?? 0) + 1);
    if (!eligible.has(pr) || pr.body === undefined || ids.size !== 1 || (pr.state === "MERGED" && !hasTrailer)) continue;
    const [id] = ids;
    if (!plan.byId.has(id) && combined.byId.has(id)) owners.set(id, pr);
  }
  for (const id of owners.keys()) if (claimants.get(id) !== 1) owners.delete(id);
  return owners;
}

/**
 * Live classification for Inbox writes. `loadPlanFn` defaults to
 * {@link loadPlan}'s torn-read-guarded read (W1-T2220 remedy (a)); `POST /v1/inbox/approve` passes {@link
 * loadPlanAtRef} instead (remedy (c)) since only it gates an irreversible action here. The read routes go through
 * {@link classifyAllProposalsMemo}; this path shares only the per-commit anchor grep and the per-plan-object fragment
 * verdicts, both of which answer exactly what a recompute would.
 */
function classifyAllProposals(deps: PanelGraphDeps, loadPlanFn: (planPath: string) => Plan = deps.readPlanSnapshot ?? loadPlan,
  only?: string, lapseDeclines = true): ClassifiedInbox {
  const plan = loadPlanFn(deps.planPath);
  const readProposals = inboxProposalReader(deps);
  const ledgerLines = readLedgerLines(deps.ledgerPath);
  const { projection, boardReferents, askPlan, askProjection } = projectInboxPlan(deps, plan, ledgerLines, readProposals);
  const sha = (deps.inboxMainSha ?? readOriginMainSha)(deps.root);
  const pass = prepareInboxPass(deps, readProposals(), askPlan, askProjection, ledgerLines, anchorGrepFor(deps, sha), boardReferents,
    undefined, undefined, plan);
  // W1-T13188: a write classifies only the proposal it acts on; `proposals` stays whole for existence checks.
  const classified = only === undefined ? pass.proposals : pass.proposals.filter((p) => p.id === only);
  return { plan, registryPath: pass.registryPath, proposals: pass.proposals, classifications: classified.map(p => pass.classifyOne(p, lapseDeclines)), ledgerLines, projection };
}

/** The plan's change stamp when it is read off disk: tasks.yaml plus every entry of its shard directory. */
function planFilesStamp(planPath: string, stat: (path: string) => string | undefined, listDir: (path: string) => string[] | undefined): string {
  const shardDir = join(dirname(planPath), "tasks.d");
  const shards = listDir(shardDir) ?? [];
  return JSON.stringify([stat(planPath), shards.map((name) => [name, stat(join(shardDir, name))])]);
}

function inboxPlanKey(deps: PanelGraphDeps): string {
  return planFilesStamp(deps.planPath, deps.inboxStatFile ?? statStamp, deps.inboxListDir ?? listDirOrUndefined) + threadPlanPin(deps.planPath);
}

/** What classifyProposal reads: task credit, unavailable dependencies and observed board referents. */
function projectionDigest(projection: Map<string, StatusProjection>, boardReferents: ReturnType<typeof inboxBoardReferents>): string {
  const parts: string[] = [];
  for (const [id, p] of projection) parts.push(`${id}:${p.merged ? 1 : 0}:${p.indeterminate ? (p.unavailableReason ?? "unknown") : ""}`);
  return JSON.stringify([parts, [...boardReferents.states].sort(([a], [b]) => a.localeCompare(b))]);
}


/** Invalidate asks when a named ops task changes. */
function askTasksKey(plan: Plan, askPlan: Plan): string[] {
  if (askPlan === plan) return [];
  return [createHash("sha256").update(JSON.stringify(askPlan.tasks.slice(plan.tasks.length))).digest("hex")];
}

/** Every release is already a `ratify.approved` row, so this existing digest also invalidates
 * the inbox memo when one lands; no second scan or release-specific fingerprint is needed. */
function ledgerVerdictDigest(lines: LedgerLines, receipts: readonly VerdictReceipt[]): string {
  const { ratified, declined } = proposalVerdictsWithReceipts(lines, receipts);
  return JSON.stringify([[...ratified].sort(), [...declined].sort((x, y) => (x[0] < y[0] ? -1 : 1))]);
}

/** One pass's fingerprint and the inputs it was taken over. */
interface InboxFingerprint {
  key: string;
  writeKey?: string;
  sha?: string;
  plan: Plan;
  planKey?: string;
  readPlanSnapshot?: () => Plan;
  readProposals: () => Proposal[];
  projection: Map<string, StatusProjection>;
  askPlan: Plan;
  askProjection: Map<string, StatusProjection>;
  opsDeclineFlags: ReadonlyMap<string, boolean>;
  boardReferents: ReturnType<typeof inboxBoardReferents>;
  ledgerLines: LedgerLines;
  archiveReleases?: ReadonlyMap<string, string>;
  verdictReceipts: readonly VerdictReceipt[];
}

function stampInboxInputs(deps: PanelGraphDeps) {
  const stat = deps.inboxStatFile ?? statStamp;
  const stateDir = join(deps.inboxRoot, "state");
  const { registryPath, draftsPath, inflightPath, adoptionPath, attemptsPath } = inboxInputPaths(deps);
  const stamps = [registryPath, draftsPath, inflightPath, adoptionPath, attemptsPath, inboxGardenerPath(stateDir), inboxThreadStorePath(deps.inboxRoot)].map(p => stat(p) ?? null);
  return { stamps, sha: (deps.inboxMainSha ?? readOriginMainSha)(deps.root), ledgerStamp: stat(deps.ledgerPath) ?? null,
    receiptsStamp: stat(inboxVerdictReceiptsPath(stateDir)) ?? null };
}

/** Writes can check the raw ledger and receipts stamps before deciding, with no ledger read. */
function inboxWriteKey({ stamps, sha, ledgerStamp, receiptsStamp }: ReturnType<typeof stampInboxInputs>): string | undefined {
  return sha === undefined ? undefined : JSON.stringify([stamps, sha, ledgerStamp, receiptsStamp]);
}

/** Everything a fingerprint reads before merge credit, with the one read left to the caller. */
interface InboxFingerprintStage {
  /** The dependency ids of the declined ops asks, whose merge credit the flags need. */
  creditCandidates: ReadonlySet<string>;
  ledgerLines: LedgerLines;
  finish: (credited: ReadonlySet<string>) => InboxFingerprint;
}

/**
 * Stamp everything a classification reads — BEFORE reading it, so a write racing the pass invalidates the next one.
 * The ledger enters through what classification reads off it (its ratify/decline verdicts, and the projection's
 * merged facts), never its raw stamp: the daemon appends to it continuously, and a stamp would recompute on every
 * unrelated row.
 */
function inboxFingerprintStage(deps: PanelGraphDeps, state: InboxClassifyState, readPlanSnapshot?: () => Plan, archiveReleases?: ReadonlyMap<string, string>, inputs = stampInboxInputs(deps),
  verdictReceipts: readonly VerdictReceipt[] = readVerdictReceipts(join(deps.inboxRoot, "state")), incremental = false): InboxFingerprintStage {
  const { stamps, sha, ledgerStamp } = inputs;
  const receiptsKey = createHash("sha256").update(JSON.stringify(verdictReceipts)).digest("hex");
  const previous = state.ledger?.path === deps.ledgerPath && state.ledger.incremental === incremental ? state.ledger : undefined;
  if (previous === undefined || previous.stamp !== ledgerStamp || previous.receiptsKey !== receiptsKey) {
    const read = incremental ? previous?.read ?? createLedgerLinesReader(deps.ledgerPath) : undefined;
    const lines = previous?.stamp === ledgerStamp ? previous.lines : (read ?? (() => readLedgerLines(deps.ledgerPath)))();
    state.ledger = { path: deps.ledgerPath, incremental, read, stamp: ledgerStamp, receiptsKey, lines, verdictDigest: ledgerVerdictDigest(lines, verdictReceipts) };
  }
  const { lines: ledgerLines, verdictDigest } = state.ledger!;

  const snapshot = readPlanSnapshot?.();
  let plan: Plan;
  let planKey: string | undefined;
  if (snapshot !== undefined) {
    plan = snapshot;
  } else {
    planKey = inboxPlanKey(deps);
    const last = state.last;
    plan = last?.planKey !== undefined && last.planKey === planKey ? last.plan : inboxPlan(deps);
  }
  const readProposals = inboxProposalReader(deps);
  const { projection, boardReferents, askPlan, askProjection, lapseReferentPlan } = projectInboxPlan(deps, plan, ledgerLines, readProposals);
  const declineTasks = opsDeclineLapseTasks(plan, lapseReferentPlan, readProposals(), ledgerLines, verdictReceipts);
  const finish = (credited: ReadonlySet<string>): InboxFingerprint => {
    const opsDeclineFlags = opsDeclineLapseFlags(lapseReferentPlan, declineTasks, credited);
    const archiveKey = archiveReleases?.size ? [...archiveReleases].sort(([a], [b]) => a.localeCompare(b)) : null;
    const key = JSON.stringify([stamps, sha ?? null, verdictDigest, projectionDigest(askProjection, boardReferents), archiveKey,
      ...askTasksKey(plan, askPlan), [...opsDeclineFlags]]);
    return { key, writeKey: inboxWriteKey(inputs), sha, plan, planKey, readPlanSnapshot, readProposals, projection, askPlan, askProjection,
      boardReferents, ledgerLines, archiveReleases, verdictReceipts, opsDeclineFlags };
  };
  return { creditCandidates: opsDeclineCreditCandidates(declineTasks), ledgerLines, finish };
}

/** The synchronous fingerprint: merge credit through the whole-archive reader, for callers off the serve path. */
function inboxFingerprint(deps: PanelGraphDeps, state: InboxClassifyState, readPlanSnapshot?: () => Plan,
  archiveReleases?: ReadonlyMap<string, string>, inputs?: ReturnType<typeof stampInboxInputs>, verdictReceipts?: readonly VerdictReceipt[]): InboxFingerprint {
  const stage = inboxFingerprintStage(deps, state, readPlanSnapshot, archiveReleases, inputs, verdictReceipts, false);
  return stage.finish(stage.creditCandidates.size === 0 ? new Set<string>()
    : readMergeCreditedTaskIds(deps.ledgerPath, { candidates: stage.creditCandidates, readLive: () => stage.ledgerLines }).credited);
}

/** The serve-path fingerprint: the same credit, read through the sliced async reader so no archive walk holds the loop. */
async function inboxFingerprintSliced(deps: PanelGraphDeps, state: InboxClassifyState, readPlanSnapshot?: () => Plan,
  archiveReleases?: ReadonlyMap<string, string>, inputs?: ReturnType<typeof stampInboxInputs>, verdictReceipts?: readonly VerdictReceipt[]): Promise<InboxFingerprint> {
  const stage = inboxFingerprintStage(deps, state, readPlanSnapshot, archiveReleases, inputs, verdictReceipts, true);
  return stage.finish(stage.creditCandidates.size === 0 ? new Set<string>()
    : (await readMergeCreditedTaskIdsAsync(deps.ledgerPath, { candidates: stage.creditCandidates, readLive: () => stage.ledgerLines })).credited);
}

/**
 * W1-T13752 — the plan an Inbox pass classifies against. An instance's Inbox reads its own repository's plan, whose
 * other-repository tasks may name dependencies that plan cannot hold (remudero-ops carries core tasks that depend on
 * core's public ones). Those keep their unseen dependency; a task for the instance's own repository stays strict.
 * The core Inbox, which names no source instance, reads the shared strict parse as before.
 */
function inboxPlan(deps: PanelGraphDeps): Plan {
  const target = deps.inboxSourceIdentity?.repository;
  if (target === undefined) return threadStrictPlan(deps.planPath);
  return loadPlanKeepingUnseenDependencies(deps.planPath, (task) => !taskTargetsRepo(task.repo, target));
}

/** The previous result, when `fp` names exactly its inputs and the commit is known. Its ledger rows are this pass's. */
function reusableResult(state: InboxClassifyState, fp: InboxFingerprint): ClassifiedInbox | undefined {
  const last = state.last;
  if (fp.sha === undefined || last === undefined || last.plan !== fp.plan || last.key !== fp.key) return undefined;
  return last.result.ledgerLines === fp.ledgerLines ? last.result : { ...last.result, ledgerLines: fp.ledgerLines };
}

function holdInboxResult(state: InboxClassifyState, generation: object, fp: InboxFingerprint, result: ClassifiedInbox): void {
  if (state.generation !== generation) return;
  const { key, writeKey, plan, planKey, readPlanSnapshot } = fp;
  state.last = { key, writeKey, plan, planKey, readPlanSnapshot, result, at: systemClock.now() };
}

/**
 * W1-T4261: memoize GET /v1/inbox classification; in 2026-09-23 fleet measurements, 693 proposals used 81% of
 * serve CPU and made /v1/status time out. Reuse only while inbox state-file stamps, plan identity/shard stamps,
 * ledger verdicts, GitHub projection facts, and origin/main sha are unchanged. An unresolvable sha never reuses.
 * {@link classifyAllProposalsSliced} uses the same memo with a yielding recompute.
 */
export function classifyAllProposalsMemo(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): ClassifiedInbox {
  const state = inboxClassifyState(deps);
  return classifyInboxFingerprint(deps, state, inboxFingerprint(deps, state, readPlanSnapshot));
}

function classifyInboxFingerprint(deps: PanelGraphDeps, state: InboxClassifyState, fp: InboxFingerprint): ClassifiedInbox {
  const reused = reusableResult(state, fp);
  if (reused !== undefined) return reused;
  const generation = state.generation = {};
  const pass = prepareInboxPass(deps, fp.readProposals(), fp.askPlan, fp.askProjection, fp.ledgerLines, anchorGrepFor(deps, fp.sha), fp.boardReferents, fp.archiveReleases, fp.verdictReceipts, fp.plan, fp.opsDeclineFlags);
  const result = { plan: fp.plan, registryPath: pass.registryPath, proposals: pass.proposals, classifications: pass.proposals.map(p => pass.classifyOne(p)), ledgerLines: fp.ledgerLines, projection: fp.projection };
  holdInboxResult(state, generation, fp, result);
  return result;
}

/** The last classification this deps' memo holds, without computing one: what a cheap synchronous reader may show. */
export function peekClassifiedInbox(deps: PanelGraphDeps): ClassifiedInbox | undefined {
  return inboxClassifyStates.get(deps)?.last?.result;
}

/** {@link peekClassifiedInbox} with the time that classification was made: what the thread list qualifies its rows by. */
export function peekClassifiedInboxStamped(deps: PanelGraphDeps): { result: ClassifiedInbox; classifiedAtMs: number } | undefined {
  const last = inboxClassifyStates.get(deps)?.last;
  return last === undefined ? undefined : { result: last.result, classifiedAtMs: last.at };
}

const INBOX_WRITE_CLASSIFICATION_MAX_AGE_MS = 30_000;

function classifyInboxDecision(deps: PanelGraphDeps, proposalId: string, lapseDeclines = true): ClassifiedInbox {
  return freshInboxDecision(deps, proposalId, lapseDeclines)
    ?? classifyAllProposals(deps, undefined, proposalId, lapseDeclines);
}

/** The already-held Inbox result, only when its normal write freshness checks still pass. */
function freshInboxDecision(deps: PanelGraphDeps, proposalId: string, lapseDeclines = true): ClassifiedInbox | undefined {
  // Terminal verdicts judge the recorded decline, while the read memo can show it as reopened.
  const held = lapseDeclines ? peekClassifiedInboxStamped(deps) : undefined;
  if (held) {
    const age = systemClock.now() - held.classifiedAtMs;
    const last = inboxClassifyStates.get(deps)?.last;
    if (age >= 0 && age < INBOX_WRITE_CLASSIFICATION_MAX_AGE_MS && last?.writeKey !== undefined
      && held.result.classifications.some(c => c.proposalId === proposalId)
      && last.writeKey === inboxWriteKey(stampInboxInputs(deps))
      && (last.planKey === undefined ? last.readPlanSnapshot?.() === last.plan : last.planKey === inboxPlanKey(deps))) {
      return held.result;
    }
  }
  return undefined;
}

/** PRIMARY CONTROL on how long one inbox recompute holds the event loop: proposals classified between yields. Each can
 *  cost a `git grep` spawn (~8 ms) per uncached anchor, so ten is well under 200 ms even on a cold commit. */
export const INBOX_CLASSIFY_SLICE = 10;

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Cached GET /v1/inbox refresh: yield every {@link INBOX_CLASSIFY_SLICE} proposals while reads
 * serve the prior body; concurrent callers share the refresh. A cold 700-distinct-anchor fixture
 * blocked for ~5 s without slicing. See {@link classifyAllProposalsMemo}. */
export async function classifyAllProposalsSliced(
  deps: PanelGraphDeps,
  readPlanSnapshot?: () => Plan,
  yieldNow: () => Promise<void> = yieldToEventLoop,
): Promise<ClassifiedInbox> {
  const state = inboxClassifyState(deps);
  const retained = await readRetainedHumanReleases(deps);
  const inputs = stampInboxInputs(deps);
  const stored = readVerdictReceipts(join(deps.inboxRoot, "state"));
  const fp = await inboxFingerprintSliced(deps, state, readPlanSnapshot, retained.receipts, inputs,
    retained.verdictReceiptsRead ? mergeVerdictReceipts(stored, retained.verdictReceipts) : stored);
  const attentionEvidence = attentionEvidenceFor(retained, fp.ledgerLines, fp.plan, fp.projection);
  // Only a complete archive read may replace the store; a partial one keeps what the store already holds.
  const receipts = retained.verdictReceiptsRead ? { verdictReceipts: mergeVerdictReceipts(fp.verdictReceipts, fp.ledgerLines.flatMap((row) => verdictReceiptOf(row) ?? [])) } : {};
  const reused = reusableResult(state, fp);
  if (reused !== undefined) {
    let result = reused;
    if (JSON.stringify(reused.attentionEvidence) !== JSON.stringify(attentionEvidence)
      || JSON.stringify(reused.verdictReceipts) !== JSON.stringify(receipts.verdictReceipts)) {
      // Do not carry complete-read authority from an older snapshot into a partial read.
      const { verdictReceipts: _previousReceipts, ...classification } = reused;
      result = { ...classification, attentionEvidence, ...receipts };
    }
    // Readers and refresh callers must see the same complete immutable envelope.
    state.last = { ...state.last!, result };
    return result;
  }
  if (state.pending !== undefined && state.pending.generation === state.generation && state.pending.key === fp.key && state.pending.plan === fp.plan) return state.pending.promise;
  const generation = state.generation = {};
  const warmFailures = new Map<string, unknown>();
  const answers = new Map<string, boolean>();
  const pass = prepareInboxPass(deps, fp.readProposals(), fp.askPlan, fp.askProjection, fp.ledgerLines, anchorGrepFor(deps, fp.sha, warmFailures, answers), fp.boardReferents, fp.archiveReleases, fp.verdictReceipts, fp.plan, fp.opsDeclineFlags);
  const run = async (): Promise<ClassifiedInbox> => {
    await warmInboxAnchors(deps, fp.sha, pass.proposals, warmFailures, answers);
    const classifications: InboxClassification[] = [];
    for (let i = 0; i < pass.proposals.length; i += INBOX_CLASSIFY_SLICE) {
      if (i > 0) await yieldNow();
      for (const proposal of pass.proposals.slice(i, i + INBOX_CLASSIFY_SLICE)) classifications.push(pass.classifyOne(proposal));
    }
    const result = { plan: fp.plan, registryPath: pass.registryPath, proposals: pass.proposals, classifications, ledgerLines: fp.ledgerLines, projection: fp.projection, attentionEvidence, ...receipts };
    holdInboxResult(state, generation, fp, result);
    return result;
  };
  const promise = run().finally(() => {
    if (state.pending?.promise === promise) state.pending = undefined;
  });
  state.pending = { key: fp.key, plan: fp.plan, generation, promise };
  return promise;
}

/** W1-T8825: what the sender stamp of one item is built from, all of it STORED (never a clock read). */
export interface InboxProvenance {
  /** A machine-judge item's filer family (the record's judgementFamily); absent for every other item. */
  family?: string;
  receivedAt: string | null;
  /** The latest reframe / decline / restore row or thread message; absent when the item has none. */
  lastActivityAt?: string;
}

export interface InboxStores {
  fleetDecisions: DecisionStore;
  plainMessages: PlainStore;
  /** Per proposal id; absent from a store carried by a file written before senders were served. */
  provenance?: Record<string, InboxProvenance>;
  /** W1-T8831: the archived and still-snoozed items, as of the pass that read them; absent from a file written before triage. */
  triage?: Record<string, InboxTriage>;
  /** W1-T8950: the stored recommendations; absent from a file written before they were served. */
  recommendations?: RecommendationStore;
  /** W1-T18005: where each approval still being filed, or handed back unfiled, stands; absent from a file written before it was served. */
  approvals?: Record<string, ApprovalProgress>;
  /** The current repository evidence captured by the writer's pinned pass; stored advice is served only against it. */
  recommendationSource?: RecommendationQualification;
}

/** W1-T8831: one item the operator set aside. A snooze is carried only while it is still ahead of the pass that read it. */
export interface InboxTriage {
  archivedAt?: string;
  snoozedUntil?: string;
  keptAt?: string;
  keptState?: InboxKeptState;
  keptChanged?: string;
}

interface InboxKeptState {
  lane: InboxOptionLane;
  state: InboxClassification["state"];
  reasons: InboxClassification["reasons"];
  messageHash: string;
}

function inboxKeptState(proposal: Proposal, classification: InboxClassification, plain: PlainInboxMessage): InboxKeptState {
  const { headline, whatHappened, whatWeNeed, ifNothingHappens, options } = plain;
  return {
    lane: classification.state === "not_ready" || classification.state === "deferred_with_trigger" ? "notReady" : classification.state as InboxOptionLane,
    state: classification.state,
    reasons: [...classification.reasons].sort((a, b) => a.predicate.localeCompare(b.predicate) || a.detail.localeCompare(b.detail)),
    messageHash: createHash("sha256").update(JSON.stringify([proposal.summary, headline, whatHappened, whatWeNeed, ifNothingHappens, options.map(o => [o.label, o.consequence, o.intent])])).digest("hex"),
  };
}

function keptStateChange(before: InboxKeptState, after: InboxKeptState): string | undefined {
  const changes: string[] = [];
  const stateReason: Record<InboxClassification["state"], string> = {
    ready: "its proof is now ready", not_ready: "its proof needs another check",
    drafting: "the proposal is now being drafted", deferred_with_trigger: "the proposal is now waiting for a trigger",
    ratified: "the proposal was approved", declined: "the proposal was declined", retired: "the proposal no longer needs a decision",
  };
  if (before.state !== after.state || before.lane !== after.lane) changes.push(stateReason[after.state]);
  if (JSON.stringify(before.reasons) !== JSON.stringify(after.reasons)) changes.push("its classification reasons changed");
  if (before.messageHash !== after.messageHash) changes.push("the proposal was redrafted");
  return changes.length > 0 ? changes.join("; ") : undefined;
}

function isInboxKeptState(raw: unknown): raw is InboxKeptState {
  if (!isRecord(raw)) return false;
  return ["ready", "drafting", "notReady", "declined"].includes(String(raw.lane)) &&
    ["ready", "drafting", "not_ready", "deferred_with_trigger", "declined"].includes(String(raw.state)) &&
    typeof raw.messageHash === "string" && /^[a-f0-9]{64}$/.test(raw.messageHash) &&
    Array.isArray(raw.reasons) && raw.reasons.every(r => isRecord(r) && typeof r.predicate === "string" && typeof r.detail === "string");
}

/** W1-T8831: the operator's archive and snooze marks, kept where ledger rotation cannot shed them. */
export function inboxTriagePath(stateDir: string): string {
  return join(stateDir, "inbox-triage.json");
}

function readTriage(stateDir: string): Record<string, InboxTriage> {
  try {
    const parsed = JSON.parse(readFileSync(inboxTriagePath(stateDir), "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, InboxTriage> = {};
    for (const [id, raw] of Object.entries(parsed)) {
      if (raw === null || typeof raw !== "object") continue;
      const { archivedAt, snoozedUntil, keptAt, keptState, keptChanged } = raw as Record<string, unknown>;
      const entry: InboxTriage = {
        ...(typeof archivedAt === "string" && Number.isFinite(Date.parse(archivedAt)) ? { archivedAt } : {}),
        ...(typeof snoozedUntil === "string" && Number.isFinite(Date.parse(snoozedUntil)) ? { snoozedUntil } : {}),
        ...(typeof keptAt === "string" && Number.isFinite(Date.parse(keptAt)) && isInboxKeptState(keptState) ? { keptAt, keptState } : {}),
        ...(typeof keptChanged === "string" ? { keptChanged } : {}),
      };
      if (entry.archivedAt !== undefined || entry.snoozedUntil !== undefined || entry.keptAt !== undefined) out[id] = entry;
    }
    return out;
  } catch {
    // deliberate: no file, or a torn one, is "nothing set aside" - an item returns to its lane rather than vanishing.
    return {};
  }
}

function putTriage(stateDir: string, held: Record<string, InboxTriage>, id: string, entry: InboxTriage): InboxTriage | undefined {
  if (entry.archivedAt === undefined && entry.snoozedUntil === undefined && entry.keptAt === undefined) delete held[id];
  else held[id] = entry;
  writeAtomic(inboxTriagePath(stateDir), JSON.stringify(held) + "\n");
  return held[id];
}

/** Set (or clear) one item's archive mark. Idempotent: archiving an archived item keeps its first instant. Returns the entry now held. */
export function setInboxArchived(stateDir: string, id: string, archived: boolean, nowIso: string): InboxTriage | undefined {
  const held = readTriage(stateDir);
  const { archivedAt, keptAt: _keptAt, keptState: _keptState, keptChanged: _changed, ...rest } = held[id] ?? {};
  return putTriage(stateDir, held, id, archived ? { ...rest, archivedAt: archivedAt ?? nowIso } : rest);
}

/** Set one item's snooze instant, or wake it now with null. Idempotent. Returns the entry now held. */
export function setInboxSnoozed(stateDir: string, id: string, until: string | null): InboxTriage | undefined {
  const held = readTriage(stateDir);
  const { snoozedUntil: _dropped, keptAt: _keptAt, keptState: _keptState, keptChanged: _changed, ...rest } = held[id] ?? {};
  return putTriage(stateDir, held, id, until === null ? rest : { ...rest, snoozedUntil: until });
}

function clearInboxKeep(stateDir: string, id: string): void {
  const held = readTriage(stateDir);
  if (held[id]?.keptAt === undefined) return;
  const { keptAt: _keptAt, keptState: _keptState, keptChanged: _changed, ...rest } = held[id]!;
  putTriage(stateDir, held, id, rest);
}

/** An existing decision verb clears archive and keep; a snooze is left alone. */
export function clearInboxArchive(stateDir: string, id: string): boolean {
  const mark = readTriage(stateDir)[id];
  if (mark?.archivedAt === undefined && mark?.keptAt === undefined) return false;
  setInboxArchived(stateDir, id, false, "");
  return true;
}

/** A changed observation permanently lapses the decision; reads can explain it without writing. */
export function lapseInboxKeeps(stateDir: string, classified: Pick<ClassifiedInbox, "proposals" | "classifications">): void {
  const held = readTriage(stateDir);
  const plain = readPlainStore(plainStorePath(stateDir));
  const byId = new Map(classified.proposals.map(p => [p.id, p]));
  let changed = false;
  for (const classification of classified.classifications) {
    const mark = held[classification.proposalId];
    const proposal = byId.get(classification.proposalId);
    if (mark?.keptState === undefined || mark.keptChanged !== undefined || proposal === undefined) continue;
    const reason = keptStateChange(mark.keptState, inboxKeptState(proposal, classification, plainInboxMessage(proposal, plain)));
    if (reason) { mark.keptChanged = reason; changed = true; }
  }
  if (changed) writeAtomic(inboxTriagePath(stateDir), JSON.stringify(held) + "\n");
}

/** A proposal that leaves the registry drops its marks. Written only when something is dropped. Returns how many. */
export function pruneInboxTriage(stateDir: string, liveIds: Iterable<string>): number {
  const held = readTriage(stateDir);
  const live = new Set(liveIds);
  const gone = Object.keys(held).filter((id) => !live.has(id));
  if (gone.length === 0) return 0;
  for (const id of gone) delete held[id];
  writeAtomic(inboxTriagePath(stateDir), JSON.stringify(held) + "\n");
  return gone.length;
}

/** The marks that hold at nowMs for the given ids: every archive, and each snooze still ahead. */
function activeTriage(stateDir: string, ids: ReadonlySet<string>, nowMs: number): Record<string, InboxTriage> {
  const out: Record<string, InboxTriage> = {};
  for (const [id, entry] of Object.entries(readTriage(stateDir))) {
    if (!ids.has(id)) continue;
    const snoozed = entry.snoozedUntil !== undefined && Date.parse(entry.snoozedUntil) > nowMs;
    const active: InboxTriage = { ...entry, ...(snoozed ? { snoozedUntil: entry.snoozedUntil } : { snoozedUntil: undefined }) };
    if (active.archivedAt !== undefined || active.snoozedUntil !== undefined || active.keptAt !== undefined) out[id] = active;
  }
  return out;
}

/** The earliest snooze instant still ahead of nowMs: when the slow lane's next recompute is due for a snooze. Null when none. */
export function nextInboxSnoozeWake(stateDir: string, nowMs: number): string | null {
  const ahead = Object.values(readTriage(stateDir)).flatMap((e) => (e.snoozedUntil !== undefined && Date.parse(e.snoozedUntil) > nowMs ? [e.snoozedUntil] : []));
  return ahead.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
}

export { inboxFirstSeenPath, readInboxFirstSeen };

/**
 * Record nowIso as the first-seen instant of every id the store does not hold yet. Written by the slow lane
 * only, never rewritten for an id it holds, and never pruned: an id that leaves and returns keeps its first time.
 * Returns how many ids were added.
 */
export function recordInboxFirstSeen(stateDir: string, ids: Iterable<string>, nowIso: string): number {
  const held = readInboxFirstSeen(stateDir);
  const added = [...new Set(ids)].filter((id) => held[id] === undefined);
  if (added.length === 0) return 0;
  for (const id of added) held[id] = nowIso;
  writeAtomic(inboxFirstSeenPath(stateDir), JSON.stringify(held) + "\n");
  return added.length;
}

const ACTIVITY_STEPS: ReadonlySet<string> = new Set(["panel.proposal_reframe_requested", "panel.proposal_declined", "panel.proposal_restored"]);

/** What the sender stamps are built from: the plan for a ruling, the ledger for verdict rows. */
export interface InboxProvenanceEvidence {
  /** W1-T8831: the instant a snooze is judged against; the system clock when absent. */
  nowMs?: number;
  /** The repository whose captured source may qualify stored advice; a source captured for another reads as none. */
  recommendationRepository?: string;
  plan?: Pick<Plan, "byId">;
  ledgerLines?: ReadonlyArray<Record<string, unknown>>;
}

function inboxProvenance(inboxRoot: string, proposals: ReadonlyArray<{ id: string }>, evidence: InboxProvenanceEvidence): Record<string, InboxProvenance> {
  const stateDir = join(inboxRoot, "state");
  const firstSeen = readInboxFirstSeen(stateDir);
  const threads = readAllThreads({ threadStorePath: inboxThreadStorePath(inboxRoot) });
  const rowAt = new Map<string, string[]>();
  for (const row of evidence.ledgerLines ?? []) {
    if (typeof row.step !== "string" || !ACTIVITY_STEPS.has(row.step) || typeof row.task_id !== "string" || typeof row.ts !== "string") continue;
    rowAt.set(row.task_id, [...(rowAt.get(row.task_id) ?? []), row.ts]);
  }
  const out: Record<string, InboxProvenance> = {};
  for (const { id } of proposals) {
    const judged = /^machine-judge:(.+)$/.exec(id);
    const task = judged ? evidence.plan?.byId.get(judged[1]!) : undefined;
    const messages = threads.status === "ok" ? (threads.threads.get(inboxThreadId(id)) ?? []) : [];
    const lastActivityAt = latestInstant([
      ...(rowAt.get(id) ?? []),
      ...messages.map((m) => (Number.isFinite(m.ts) ? fixedClock(m.ts).iso() : null)),
    ]);
    out[id] = {
      ...(task ? { family: judgementFamily(task) } : {}),
      receivedAt: task?.risk_ruling?.judged_at ?? firstSeen[id] ?? null,
      ...(lastActivityAt === null ? {} : { lastActivityAt }),
    };
  }
  return out;
}

export function readInboxStores(inboxRoot: string, proposals: ReadonlyArray<{ id: string }>, evidence: InboxProvenanceEvidence = {}): InboxStores {
  const stateDir = join(inboxRoot, "state");
  const ids = new Set(proposals.map((p) => p.id));
  const narrow = <T>(store: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(store).filter(([id]) => ids.has(id)));
  const captured = readRecommendationSource(stateDir);
  const recommendationSource = captured && (evidence.recommendationRepository === undefined || captured.repository === evidence.recommendationRepository) ? narrowQualification(captured, ids) : undefined;
  return { fleetDecisions: narrow(fleetLaneStoreForDisplay(stateDir)), plainMessages: narrow(readPlainStore(plainStorePath(stateDir))), recommendations: narrow(readRecommendationStore(recommendationStorePath(stateDir))), ...(recommendationSource ? { recommendationSource } : {}), provenance: inboxProvenance(inboxRoot, proposals, evidence), triage: activeTriage(stateDir, ids, evidence.nowMs ?? systemClock.now()),
    approvals: readApprovalProgress(stateDir, proposals) };
}

export type InboxSnapshotAttention =
  | { state: "unknown"; coverage: "partial" | "unavailable"; countSemantics: "observed_snapshot_not_verified" }
  | { state: "observed"; coverage: "complete"; countSemantics: "observed_snapshot_not_verified"; repository: string; instance: string;
      snapshotKey: string; attention: ThreadSummaryView["attention"]; waitingOn: ThreadSummaryView["waitingOn"] };

/** Pure projection of a validated retained census, never live-thread coherence or write authority. */
export function snapshotAttentionProjection(content: PersistedInboxContent, scope?: { repository?: string; instance?: string }): (id: string) => InboxSnapshotAttention {
  const unknown = (coverage: "partial" | "unavailable" = "unavailable"): InboxSnapshotAttention => ({ state: "unknown", coverage, countSemantics: "observed_snapshot_not_verified" });
  const census = content.attentionCensus, owned = content.snapshotScope;
  if (!content.snapshotKey || !validInboxSnapshot(content) || !census || census.countSemantics !== "observed_snapshot_not_verified" ||
    scope === undefined || typeof scope.repository !== "string" || scope.repository.length === 0 || !scope.instance || owned?.repository !== scope.repository || owned.instance !== scope.instance ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope.repository) || !/^[A-Za-z0-9_.-]{1,120}$/.test(scope.instance)) return () => unknown();
  if (content.complete !== true || census.state === "partial") return () => unknown("partial");
  const counts = { decision: 0, reply: 0, in_progress: 0, history: 0, awaiting_daemon: 0 };
  const seen = new Set<string>();
  const valid = census.items.every(item => {
    if (!item || typeof item.proposalId !== "string" || item.threadId !== inboxThreadId(item.proposalId) || seen.has(item.proposalId) ||
      !Object.hasOwn(counts, item.attention) || (item.waitingOn !== "operator" && item.waitingOn !== "daemon")) return false;
    seen.add(item.proposalId); counts[item.attention]++; return true;
  });
  if (!valid || Object.values(census.sources).some(state => state !== "observed") ||
    (Object.keys(counts) as Array<keyof typeof counts>).some(key => counts[key] !== census.counts[key] || counts[key] !== census.verifiedCounts[key])) return () => unknown();
  const items = new Map(census.items.map(item => [item.proposalId, item]));
  return id => {
    const item = items.get(id);
    return item ? { state: "observed", coverage: "complete", countSemantics: "observed_snapshot_not_verified", repository: scope.repository!, instance: scope.instance!,
      snapshotKey: content.snapshotKey!, attention: item.attention, waitingOn: item.waitingOn } : unknown();
  };
}

/** W1-T13694: a ready card is not ratified yet, so its stamp reads as what approval would record, not as done. */
export function pendingStampLine(stampLine: string | undefined): string | undefined {
  return stampLine?.replace(/ — RATIFIED \d{4}-\d{2}-\d{2} -> /, " — on approval -> ");
}

/** GET /v1/inbox's lanes over one pass and the stores the slow lane persisted with it (none carried: the stores now). */
export function inboxLanes(classified: Pick<ClassifiedInbox, "proposals" | "classifications" | "ledgerLines"> & { plan?: Pick<Plan, "byId">; stores?: InboxStores }, inboxRoot: string,
  snapshot?: { content: PersistedInboxContent; scope?: { repository?: string; instance?: string } }) {
  const { proposals, classifications, ledgerLines } = classified;
  const stores = classified.stores ?? readInboxStores(inboxRoot, proposals, { plan: classified.plan, ledgerLines });
  // W1-T4087: every item carries its plain message — the stored one, or its kind's template.
  const plainStore = stores.plainMessages;
  const approvals = stores.approvals ?? {};
  const restoredForReview = new Set(classifications.filter(c => c.retirement?.state === "restored_for_review").map(c => c.proposalId));
  const capturedById = new Map(classifications.map(c => [c.proposalId, c]));
  // W1-T8825: who sent each item and when, from stored instants only.
  const senderOf = (id: string): InboxSender => {
    const known = stores.provenance?.[id];
    return inboxSender(id, { family: known?.family, receivedAt: known?.receivedAt ?? null, activity: [known?.lastActivityAt] });
  };

  // W1-T8826: the plain message with each option's intent and, per lane, the route that performs it — attached here, never stored.
  const servedPlain = (proposal: Proposal, lane: InboxOptionLane) => servePlainOptions(plainWithApproval(plainInboxMessage(proposal, plainStore), lane === "declined" ? undefined : approvals[proposal.id]), lane, proposal.id,
    isAgeOnlyInboxInformation(proposal) && classifiedInboxOwner(proposal, capturedById.get(proposal.id) ?? {}) === "fleet");
  // W1-T8950: an operator item's recommended decision, current for its summary and lane, with its route attached here.
  const recommended = (proposal: { id: string; summary: string }, lane: InboxOptionLane): { recommendation?: ServedRecommendation } => {
    const recommendation = recommendationFor(proposal, lane, stores.recommendations ?? {}, capturedById.get(proposal.id), stores.recommendationSource);
    return recommendation ? { recommendation } : {};
  };

  const reopened = (c: InboxClassification): { reopenedBecause?: string } => {
    const why = (c as InboxClassification & { reopenedBecause?: unknown }).reopenedBecause;
    return typeof why === "string" ? { reopenedBecause: why } : {};
  };
  const allReady: InboxReadyItem[] = [];
  const allDrafting: InboxDraftingItem[] = [];
  const allNotReady: InboxNotReadyItem[] = [];
  const allDeclined: InboxDeclinedItem[] = [];
  const byId = new Map(proposals.map((p) => [p.id, p]));
  for (const classification of classifications) {
    const proposal = byId.get(classification.proposalId);
    if (!proposal) continue; // unreachable — classifications are 1:1 with proposals
    if (classification.state === "ready") {
      allReady.push({
        ...senderOf(proposal.id),
        proposalId: proposal.id,
        summary: proposal.summary,
        plain: servedPlain(proposal, "ready"),
        ...recommended(proposal, "ready"),
        ...reopened(classification),
        stampLine: pendingStampLine(classification.draft?.stampLine),
        draftedTasks: classification.draft ? draftedTaskSummaries(classification.draft.fragmentYaml, proposal.id) : [],
        ...(classification.skillFile ? { skillEvalStatus: skillEvalInboxStatus(classification.skillFile.markdown,
          classification.skillEval, classification.skillEvalAuto) } : {}),
      });
    } else if (classification.state === "drafting") {
      allDrafting.push({ ...senderOf(proposal.id), proposalId: proposal.id, summary: proposal.summary, plain: servedPlain(proposal, "drafting"), ...recommended(proposal, "drafting"), spawnedAt: classification.draftSpawnedAt ?? "" });
    } else if (classification.state === "declined") {
      allDeclined.push({
        ...senderOf(proposal.id),
        proposalId: proposal.id,
        summary: proposal.summary,
        plain: servedPlain(proposal, "declined"),
        ...recommended(proposal, "declined"),
        reason: classification.declinedReason ?? "declined by an operator",
      });
    } else if (classification.state === "not_ready" || classification.state === "deferred_with_trigger") {
      // W1-T2604 (finding (i)): the failing predicate(s) classifyProposal already named,
      // never a bare "not_ready" — see InboxNotReadyItem's own doc.
      allNotReady.push({
        ...reopened(classification),
        ...(classification.retirement ? { retirement: classification.retirement } : {}),
        ...(classification.needsTriageReason ? { needsTriageReason: classification.needsTriageReason } : {}),
        ...senderOf(proposal.id), proposalId: proposal.id, summary: proposal.summary, plain: servedPlain(proposal, "notReady"), ...recommended(proposal, "notReady"), reasons: classification.reasons,
        state: classification.state, ...(classification.trigger ? { trigger: classification.trigger } : {}),
        resolution: { method: "POST", path: "/v1/inbox/reframe", fields: { proposalId: proposal.id } },
      });
    }
  }
  // W1-T8831: an archived or still-snoozed item is listed in its own section and in no other, nor in any count.
  // Archived wins over snoozed. Nothing here touches the classification: an item set aside is the same state underneath.
  const triage = stores.triage ?? {};
  const archived: InboxSetAsideItem[] = [];
  const snoozed: InboxSetAsideItem[] = [];
  const kept: InboxSetAsideItem[] = [];
  const classificationById = new Map(classifications.map(c => [c.proposalId, c]));
  const unsetAside = <T extends { proposalId: string }>(items: T[], lane: InboxSetAsideItem["lane"]): (T & { keptChanged?: string; approval?: ApprovalProgress })[] => items.flatMap((listed) => {
    const approval = lane === "declined" ? undefined : approvals[listed.proposalId];
    const item = approval ? { ...listed, approval } : listed;
    const mark = triage[item.proposalId];
    if (mark === undefined) return [item];
    if (mark.archivedAt !== undefined || mark.snoozedUntil !== undefined) {
      (mark.archivedAt === undefined ? snoozed : archived).push({ ...item, lane, ...mark } as unknown as InboxSetAsideItem);
      return [];
    }
    const proposal = byId.get(item.proposalId)!;
    const classification = classificationById.get(item.proposalId)!;
    const keptChanged = mark.keptChanged ?? (mark.keptState && keptStateChange(mark.keptState, inboxKeptState(proposal, classification, plainInboxMessage(proposal, plainStore))));
    if (mark.keptAt && mark.keptState && !keptChanged) {
      kept.push({ ...item, lane, keptAt: mark.keptAt } as unknown as InboxSetAsideItem);
      return [];
    }
    return [{ ...item, ...(keptChanged ? { keptChanged } : {}) }];
  });
  // W1-T13694: a folded twin leaves every lane, not only needsYou, so section=ready and its count list a task once.
  const folded = foldedTwinAsks(classifications.filter((c) => byId.has(c.proposalId)));
  const unfolded = <T extends { proposalId: string }>(items: T[]) => items.filter((item) => !folded.has(item.proposalId));
  const ready = unsetAside(unfolded(allReady), "ready");
  const drafting = unsetAside(unfolded(allDrafting), "drafting");
  const notReady = unsetAside(unfolded(allNotReady), "notReady");
  const declined = unsetAside(unfolded(allDeclined), "declined");
  // W1-T4086: split every lane by who must act. `needsYou` holds only the operator's items;
  // `fleet` holds the fleet's own findings with the lane each sits in. The top-level
  // lanes retain records; only the shared projection selects the operator's asks (W1-T5340).
  const ownerOf = (id: string) => restoredForReview.has(id) ? "operator" as const : classifiedInboxOwner(byId.get(id) ?? { id }, capturedById.get(id) ?? {});
  const isOperator = (item: { proposalId: string }) => ownerOf(item.proposalId) === "operator";
  // W1-T18005: an approval still being filed asks the operator for nothing; one handed back asks again.
  const filing = (id: string) => approvals[id] !== undefined && approvals[id].state !== "returned" && classificationById.get(id)?.state !== "declined";
  const humanGates = projectProposalHumanGates(classifications.filter((c) => byId.has(c.proposalId) && !filing(c.proposalId)), "core", ownerOf);
  const asks = new Set(humanGates.gates.map((gate) => decodeURIComponent(gate.key.split(":")[2]!)));
  const isAsk = (item: { proposalId: string }) => asks.has(item.proposalId);
  // W1-T13479: a verify-human ask and its machine-judge twin are the same question; the lanes above already list one.
  const operatorItems = <T extends { proposalId: string }>(items: T[]) => items.filter((item) => isOperator(item))
    .map((item) => ({ ...item, classification: isAsk(item) ? "ASK" as const : "RECORD" as const }));
  const fleetDecisions = fleetLaneDecisions(ledgerLines as never, stores.fleetDecisions);
  const needsYou = {
    ready: operatorItems(ready),
    drafting: operatorItems(drafting),
    notReady: operatorItems(notReady),
    declined: operatorItems(declined),
  };
  const fleet: InboxFleetItem[] = [
    ...ready.map((i) => ({ from: i.from, receivedAt: i.receivedAt, lastActivityAt: i.lastActivityAt, groupKey: i.groupKey, proposalId: i.proposalId, summary: i.summary, plain: i.plain, keptChanged: i.keptChanged, lane: "ready" as const })),
    ...drafting.map((i) => ({ from: i.from, receivedAt: i.receivedAt, lastActivityAt: i.lastActivityAt, groupKey: i.groupKey, proposalId: i.proposalId, summary: i.summary, plain: i.plain, keptChanged: i.keptChanged, lane: "drafting" as const })),
    ...notReady.map((i) => ({ from: i.from, receivedAt: i.receivedAt, lastActivityAt: i.lastActivityAt, groupKey: i.groupKey, proposalId: i.proposalId, summary: i.summary, plain: i.plain, keptChanged: i.keptChanged, lane: "notReady" as const })),
    ...declined.map((i) => ({ from: i.from, receivedAt: i.receivedAt, lastActivityAt: i.lastActivityAt, groupKey: i.groupKey, proposalId: i.proposalId, summary: i.summary, plain: i.plain, keptChanged: i.keptChanged, lane: "declined" as const })),
  ]
    .filter((i) => !isOperator(i))
    // W1-T4089: each fleet finding's latest fleet-lane decision and its plain reason.
    .map((i) => ({ ...i, ...fleetDecisions.get(i.proposalId) }));
  const counts = {
    ready: ready.length,
    drafting: drafting.length,
    notReady: notReady.length,
    declined: declined.length,
    fleet: fleet.length,
    archived: archived.length,
    snoozed: snoozed.length,
    kept: kept.length,
    needsYou: {
      ready: needsYou.ready.filter(isAsk).length, drafting: needsYou.drafting.filter(isAsk).length,
      notReady: needsYou.notReady.filter(isAsk).length, declined: needsYou.declined.filter(isAsk).length,
    },
  };
  const attention = snapshot && snapshotAttentionProjection(snapshot.content, snapshot.scope);
  const project = <T extends { proposalId: string }>(items: T[]) => items.map(item => ({ ...item, ...(attention ? { snapshotAttention: attention(item.proposalId) } : {}) }));
  return { ready: project(ready), drafting: project(drafting), notReady: project(notReady), declined: project(declined),
    needsYou: { ready: project(needsYou.ready), drafting: project(needsYou.drafting), notReady: project(needsYou.notReady), declined: project(needsYou.declined) },
    fleet: project(fleet), archived: project(archived), snoozed: project(snoozed), kept: project(kept), counts, humanGates };
}

/** GET /v1/inbox (W1-T110): read-scoped ready/drafting tiers as in `rmd inbox`, plus `notReady`
 * (W1-T2604, {@link InboxNotReadyItem}); exclude ratified/retired proposals. Expose `declined`
 * (W1-T3408) so restore arguments remain discoverable. Card actions use the shared write-token scope. */
/** Read-only qualification of maintained source evidence; never starts classification or history IO. */
function qualifyMaintainedInbox(deps: PanelGraphDeps): ReturnType<NonNullable<Route["cacheQualification"]>> {
  if (!deps.inboxFromSlowLane) return undefined;
  const planSource = deps.readPlanSource?.();
  if (planSource?.state === "unavailable") return { status: 503, body: {
    error: "plan_source_unavailable", detail: "Current plan evidence is unavailable.", planSource,
  } };
  if (planSource?.state === "stale") return { status: 503, body: {
    error: "inbox_snapshot_stale", detail: "Current plan evidence is stale; wait for a qualified maintained classification.", planSource,
  } };
  const read = readSlowLaneInbox(deps);
  if (!read) return { status: 503, body: { error: "inbox_not_ready", detail: "The slow lane has not persisted a classification yet." } };
  if (!read.snapshotKey) return { status: 503, body: { error: "inbox_snapshot_pending", detail: "A keyed maintained classification is not available yet." } };
  const age = systemClock.now() - Date.parse(read.classifiedAt ?? "");
  if (age > INBOX_STALE_AFTER_MS && inboxRenewing(deps)) return { status: 503, body: INBOX_RENEWING };
  if (!Number.isFinite(age) || age < 0 || age > INBOX_STALE_AFTER_MS) return {
    status: 503, body: { error: "inbox_snapshot_stale", detail: "The maintained Inbox classification is not source-verified fresh." },
  };
  return { key: read.snapshotKey };
}

/** W1-T13292: the `shape` value that asks an Inbox list read for each row's list fields only. */
export const INBOX_LIST_SHAPE = "list";

/** W1-T13292: the fields the Console's mailbox row renders, copied from a full Inbox row when present. */
const INBOX_LIST_ROW_FIELDS = ["proposalId", "from", "summary", "receivedAt", "lastActivityAt", "groupKey", "lane", "state", "classification",
  "snapshotAttention", "archivedAt", "snoozedUntil", "awaitingCoreRefresh", "approval"] as const;

/** W1-T13292: one Inbox row with its list fields only: no reasons, plain, draftedTasks or resolution text. The plain
 *  text's options become `optionCount`, and the recommendation keeps its `action` and `group`. */
export function inboxListRow<T extends object>(item: T): Record<string, unknown> {
  const row = item as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of INBOX_LIST_ROW_FIELDS) if (row[field] !== undefined) out[field] = row[field];
  const options = (row.plain as { options?: unknown } | undefined)?.options;
  if (Array.isArray(options)) out.optionCount = options.length;
  const recommendation = row.recommendation as { action?: unknown; group?: unknown } | undefined;
  if (recommendation && typeof recommendation === "object") {
    out.recommendation = { ...(recommendation.action === undefined ? {} : { action: recommendation.action }), ...(recommendation.group === undefined ? {} : { group: recommendation.group }) };
  }
  return out;
}

export function buildInboxRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route {
  const qualify: NonNullable<Route["cacheQualification"]> = (req) => {
    const source = qualifyMaintainedInbox(deps);
    if (!source || "status" in source) return source;
    const shape = inboxShapeOf(req.url);
    if ("error" in shape) return { status: 400, body: { error: "invalid_request", detail: shape.error } };
    if (shape.section !== undefined && shape.section !== "needsYou") {
      const cursor = readSnapshotCursor(shape.page.cursor, source.key, shape.section);
      if ("error" in cursor) { const { status, ...body } = cursor; return { status, body }; }
    }
    return source;
  };
  return {
    method: "GET",
    path: "/v1/inbox",
    scope: "read",
    cacheQualification: qualify,
    settle: () => renewLateInbox(deps),
    // A read writes nothing: the ratified-row prune and the fleet lane's snapshot (W1-T4089) are the slow lane's (inbox-view.ts).
    handler: async (req, res) => {
      await renewLateInbox(deps);
      const qualified = qualify(req);
      if (qualified && "status" in qualified) { sendJson(res, qualified.status, qualified.body); return; }
      const shape = inboxShapeOf(req.url);
      if ("error" in shape) {
        sendJson(res, 400, { error: "invalid_request", detail: shape.error });
        return;
      }
      if (refusePlanSourceUnavailable(deps, res)) return;
      const read = await inboxRead(deps, readPlanSnapshot);
      if (!read) return void inboxNotReady(res);
      if (deps.inboxFromSlowLane && !read.snapshotKey) {
        sendJson(res, 503, { error: "inbox_snapshot_pending", detail: "The maintained classification has no shared snapshot identity yet." }); return;
      }
      const full = read.lanes();
      // W1-T13292: shape=list keeps each row's list fields only; any other shape (or none) is the full body, as before.
      const listShape = new URL(req.url ?? "/", "http://localhost").searchParams.get("shape") === INBOX_LIST_SHAPE;
      const rows = <T extends object>(items: T[]): T[] => (listShape ? items.map((item) => inboxListRow(item) as T) : items);
      const { counts } = full;
      const ready = rows(full.ready), drafting = rows(full.drafting), notReady = rows(full.notReady), declined = rows(full.declined);
      const fleet = rows(full.fleet), archived = rows(full.archived), snoozed = rows(full.snoozed), kept = rows(full.kept);
      const needsYou = listShape ? { ready: rows(full.needsYou.ready), drafting: rows(full.needsYou.drafting), notReady: rows(full.needsYou.notReady), declined: rows(full.needsYou.declined) } : full.needsYou;
      const lanes = { ready, drafting, notReady, declined, fleet, archived, snoozed, kept };
      const at = { ...(read.snapshotKey ? { snapshotKey: read.snapshotKey } : {}), ...(deps.inboxFromSlowLane && read.classifiedAt !== undefined ? { classifiedAt: read.classifiedAt } : {}), ...withPlanSource(deps, {}) };
      if (shape.section === undefined) sendJson(res, 200, { ready, drafting, notReady, declined, needsYou, fleet, archived, snoozed, kept, counts, ...at });
      else if (shape.section === "needsYou") sendJson(res, 200, { needsYou, counts, ...at });
      else {
        if (read.snapshotKey) {
          const cursor = readSnapshotCursor(shape.page.cursor, read.snapshotKey, shape.section);
          if ("error" in cursor) { const { status, ...body } = cursor; sendJson(res, status, body); return; }
          const items = lanes[shape.section].slice(cursor.offset, cursor.offset + shape.page.limit);
          const end = cursor.offset + items.length;
          const nextCursor = end < lanes[shape.section].length ? snapshotCursor({ snapshotKey: read.snapshotKey, section: shape.section, offset: end }) : undefined;
          sendJson(res, 200, { [shape.section]: items, page: { section: shape.section, total: lanes[shape.section].length, limit: shape.page.limit,
            ...(nextCursor ? { nextCursor } : {}) }, counts, ...at });
        } else {
          const legacyRequest = readPageRequest(new URL(req.url ?? "/", "http://localhost").searchParams, 100, 500);
          if ("error" in legacyRequest) { sendJson(res, 400, { error: "invalid_request", detail: legacyRequest.error }); return; }
          const { items, page } = readPage<{ proposalId: string }>(lanes[shape.section], (item) => item.proposalId, shape.page);
          sendJson(res, 200, { [shape.section]: items, page: { section: shape.section, ...page }, counts, ...at });
        }
      }
    },
  };
}

/** GET /v1/inbox's sections. A bare GET is the whole body, as before; `?section=` answers one lane
 *  under its own key, so a console parser reading `body.fleet` or `body.needsYou` works unchanged,
 *  and a list lane pages by `?limit=` (default 100, at most 500) and `?cursor=`. */
const INBOX_LIST_SECTIONS = ["ready", "drafting", "notReady", "declined", "fleet", "archived", "snoozed", "kept"] as const;

function inboxShapeOf(
  rawUrl: string | undefined,
): { section?: undefined } | { section: "needsYou" } | { section: (typeof INBOX_LIST_SECTIONS)[number]; page: ReadPageRequest } | { error: string } {
  const params = new URL(rawUrl ?? "/", "http://localhost").searchParams;
  const section = params.get("section");
  const paged = params.has("limit") || params.has("cursor");
  if (section === null) return paged ? { error: "limit and cursor need a list section" } : {};
  if (section === "needsYou") return paged ? { error: "needsYou is not paged" } : { section };
  const listSection = INBOX_LIST_SECTIONS.find((s) => s === section);
  if (listSection === undefined) return { error: `section must be one of needsYou, ${INBOX_LIST_SECTIONS.join(", ")}` };
  const cursor = params.get("cursor");
  const limitOnly = new URLSearchParams(params);
  limitOnly.delete("cursor");
  const page = readPageRequest(limitOnly, 100, 500);
  if (!("error" in page) && cursor !== null) page.cursor = cursor;
  return "error" in page ? page : { section: listSection, page };
}

// ── W1-T4088: the inbox as threads ─────────────────────────────────────────────────────────────

/** Every operator-owned item with its plain message and state, off the SAME classification
 *  `GET /v1/inbox` renders. W1-T13456: the projection lives in inbox-thread-items.ts, which the
 *  `inbox-threads` view shares. */
function operatorThreadItems(deps: PanelGraphDeps, _readPlanSnapshot: (() => Plan) | undefined, classified: ThreadListInbox, storedPlain?: PlainStore): InboxThreadItem[] {
  const plainStore = storedPlain ?? readPlainStore(plainStorePath(join(deps.inboxRoot, "state")));
  return operatorThreadItemsOf(classified, plainStore, deps.inboxSourceIdentity ?? deps.inboxAuditScope);
}

/** Archive releases and judge receipts are memoized across requests; never reparse all rotations
 * synchronously on the serve thread or mistake an unreadable archive for proof of absence. */
const attentionLedgerMemos = new WeakMap<PanelGraphDeps, ReturnType<typeof createLedgerRotationMemo>>();
/** W1-T13622: the only lines the attention memo keeps; every other line is skipped before it is parsed. Each boot folds
 *  every ledger archive once, and parsing every line of 211 archives held serve's slow lane near 0.5 cores for minutes
 *  after each restart on 2026-11-18. A superset of the reducer's steps, so the reducer still decides. */
export const ATTENTION_LEDGER_STEPS: readonly string[] = ["ratify.approved", "verify_human.judged", ...PROPOSAL_VERDICT_RECEIPT_STEPS];
export const ATTENTION_LEDGER_LINE = new RegExp(ATTENTION_LEDGER_STEPS.map((step) => step.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
/** Exported so a test can read the memo's retention; serve reaches it only through readRetainedHumanReleases. */
export function attentionLedgerMemo(deps: PanelGraphDeps) {
  let memo = attentionLedgerMemos.get(deps);
  if (!memo) {
    memo = createLedgerRotationMemo((rows) => rows.flatMap((row): Array<Record<string, unknown>> => {
      if (row.step === "ratify.approved" || row.step === "verify_human.judged") return [row];
      const receipt = verdictReceiptOf(row);
      return receipt ? [{ ...receipt }] : [];
    }), {
      // W1-T18008: each archive's rows are kept beside the ledger, so a restart unpacks only an archive it has not seen.
      // Bump the version when the reducer keeps other fields; a changed step list changes it by itself.
      pattern: ATTENTION_LEDGER_LINE, holder: "inbox-attention",
      durableDigest: { reducerVersion: incrementalLedgerDigestVersion("1", ATTENTION_LEDGER_STEPS, ATTENTION_LEDGER_LINE) },
    });
    attentionLedgerMemos.set(deps, memo);
  }
  return memo;
}

function humanReleaseReceipt(row: Record<string, unknown>): string {
  const identity = typeof row.run_id === "string" && row.run_id
    ? row.run_id : `sha256:${createHash("sha256").update(JSON.stringify(row)).digest("hex")}`;
  const when = typeof row.ts === "string" ? ` at ${row.ts}` : "";
  const author = row.author_class === "machine" ? "; machine-authored" :
    row.author_class === "operator" ? "; operator-authored" : "; author unspecified";
  return `${row.task_id}: ratify.approved released verify-human (run ${identity}${when}${author})`;
}

/** Only positive, fully readable retained evidence can retire an ask. The live file is already
 * in the classifier fingerprint and must not be scanned a second time on each Inbox read. */
async function readRetainedHumanReleases(deps: PanelGraphDeps) {
  const ledger = await readLedgerUnionRecordsMemoized(dirname(deps.ledgerPath), attentionLedgerMemo(deps), {
    step: [...ATTENTION_LEDGER_STEPS], readLiveRecords: () => [], refuseIncomplete: true,
  });
  const receipts = new Map<string, string>();
  const verdictReceipts = ledger.ok ? ledger.rows.flatMap((row) => verdictReceiptOf(row) ?? []) : [];
  const judges = new Map<string, Record<string, unknown>>();
  if (ledger.ok) {
    for (const row of ledger.rows) {
      if (row.step === "ratify.approved" && row.released === "verify-human" && typeof row.task_id === "string") {
        receipts.set(row.task_id, humanReleaseReceipt(row).slice(0, 512));
      }
      if (row.step === "verify_human.judged" && typeof row.task_id === "string") {
        judges.set(row.task_id, row);
      }
    }
  }
  const archiveLedger = ledger.unread.length > 0 || ledger.archiveCount === 0 ? "unavailable" as const : "partial" as const;
  return { receipts, judges, archiveLedger, verdictReceipts, verdictReceiptsRead: ledger.ok };
}

function attentionEvidenceFor(retained: Awaited<ReturnType<typeof readRetainedHumanReleases>>, live: LedgerLines, plan: Plan, projection: ReadonlyMap<string, StatusProjection>): InboxAttentionEvidence {
  const releases = new Map(retained.receipts);
  const judges = new Map(retained.judges);
  for (const row of live) {
    if (typeof row.task_id !== "string") continue;
    if (row.step === "ratify.approved" && row.released === "verify-human") releases.set(row.task_id, humanReleaseReceipt(row).slice(0, 512));
    if (row.step === "verify_human.judged") {
      judges.set(row.task_id, row);
    }
  }
  const rulings = currentVerifyHumanRulings([...judges.values()], id => {
    const task = plan.byId.get(id);
    if (!task || task.depends_on.some(dep => projection.get(dep) === undefined || projection.get(dep)?.indeterminate)) return undefined;
    return unmetDependencies(plan, task, t => projection.get(t.id)?.merged === true).length === 0;
  });
  return { archiveLedger: retained.archiveLedger, releases: [...releases],
    judges: [...rulings].map(([id, ruling]) => [id, { ...ruling, reason: ruling.reason.slice(0, 300),
      ...(ruling.state === "judged" ? { at: ruling.at?.slice(0, 64) ?? null } : {}) }]) };
}

/** One slow-lane census over the same owned content the section pages will use. */
export function materializeInboxAttentionCensus(deps: PanelGraphDeps, classified: ClassifiedInbox, stores: InboxStores, content: unknown,
  threads = readAllThreads({ threadStorePath: inboxThreadStorePath(deps.inboxRoot) })) {
  if (threads.status !== "ok") throw new Error("Inbox attention thread evidence is unavailable");
  const evidence = classified.attentionEvidence;
  if (!evidence) throw new Error("Inbox attention classification evidence is unavailable");
  const plan = classified.plan;
  const releaseReceipts = new Map(evidence.releases);
  const { registryPath } = inboxInputPaths(deps);
  const registry = parseProposalRegistryResult(readFileIfExists(registryPath));
  const state = (stamp: string | undefined) => stamp === undefined || stamp.startsWith("unreadable:") ? "unavailable" as const : "observed" as const;
  return buildAttentionCensus({
    retirementSource: (content as { retirementSource?: "observed" | "absent" | "unavailable" }).retirementSource,
    classificationContent: content,
    views: listThreadViews(operatorThreadItems(deps, undefined, classified, stores.plainMessages), threads.threads, {}),
    classifications: classified.classifications,
    taskFacts: new Map(plan.tasks.map(task => [task.id, { verify: task.verify, repo: task.repo, title: task.title, status: task.status, retirement: task.retirement, dispatchHold: task.dispatch_hold, risk: task.risk }])),
    releasedTaskIds: new Set(releaseReceipts.keys()), releaseReceipts, judgeByTask: new Map(evidence.judges),
    mergedTaskIds: new Set([...classified.projection].filter(([, value]) => value.merged).map(([id]) => id)),
    dismissalAudit: (content as { dismissalAudit?: import("./inbox-dismissal-audit.js").InboxDismissalAudit }).dismissalAudit,
    sources: { plan: deps.readPlanSource?.()?.state === "stale" ? "partial" : "observed",
      registry: registry.kind === "fault" ? "partial" : state(statStamp(registryPath)), liveLedger: state(statStamp(deps.ledgerPath)),
      archiveLedger: evidence.archiveLedger,
      githubProjection: [...classified.projection.values()].some(value => value.indeterminate) || classified.classifications.some(value => value.referentUnverified) ? "partial" : "observed" },
  });
}

/** GET /v1/inbox/attention-census — read-only, core-scoped, source-qualified. */
export function buildInboxAttentionCensusRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route {
  return {
    method: "GET", path: "/v1/inbox/attention-census", scope: "read",
    cacheQualification: () => qualifyMaintainedInbox(deps),
    settle: () => renewLateInbox(deps),
    handler: async (_req, res) => {
      res.setHeader("cache-control", "private, no-store");
      await renewLateInbox(deps);
      if (refusePlanSourceUnavailable(deps, res)) return;
      const classified = await inboxRead(deps, readPlanSnapshot);
      if (!classified) return void inboxNotReady(res);
      const builtAtMs = systemClock.now();
      const classifiedAtMs = Date.parse(classified.classifiedAt ?? "");
      if (!Number.isFinite(classifiedAtMs) || classifiedAtMs > builtAtMs) {
        sendJson(res, 503, { error: "attention_snapshot_invalid", detail: "The Inbox classification time is missing or ahead of this read; wait for a valid slow-lane classification." });
        return;
      }
      if (builtAtMs - classifiedAtMs > INBOX_STALE_AFTER_MS) {
        if (inboxRenewing(deps)) return void sendJson(res, 503, INBOX_RENEWING);
        sendJson(res, 503, { error: "attention_snapshot_stale", detail: "The slow lane's Inbox classification is stale; a fresh classification is required before reporting current attention counts." });
        return;
      }
      if (deps.inboxFromSlowLane) {
        if (!classified.attentionEvidence) {
          sendJson(res, 503, { error: "attention_evidence_pending", detail: "The slow lane has not persisted valid retained evidence yet." }); return;
        }
        if (!classified.snapshotKey || !classified.attentionCensus) {
          sendJson(res, 503, { error: "inbox_snapshot_pending", detail: "The slow lane has not persisted a keyed attention census yet." }); return;
        }
        if (deps.readPlanSource?.()?.state === "stale") {
          sendJson(res, 503, { error: "attention_snapshot_stale", detail: "Current plan evidence is stale; a fresh maintained census is required." }); return;
        }
        const builtAt = fixedClock(builtAtMs).iso();
        sendJson(res, 200, { ...classified.attentionCensus,
          ...(classified.whyMeFeedback ? { whyMeFeedback: classified.whyMeFeedback } : {}),
          source: { state: "fresh", classifiedAt: classified.classifiedAt, builtAt, verifiedAt: builtAt, ageMs: builtAtMs - classifiedAtMs },
          ...withPlanSource(deps, {}) });
        return;
      }
      const threads = readThreadsOr500(deps, res);
      if (!threads) return;
      const plan = classified.plan();
      const planSource = deps.readPlanSource?.();
      const evidence = classified.attentionEvidence;
      if (!evidence) {
        res.setHeader("retry-after", "5");
        sendJson(res, 503, { error: "attention_evidence_pending", detail: "The slow lane has not persisted attention evidence yet; no request-time history scan or empty count is substituted." });
        return;
      }
      const releaseReceipts = new Map(evidence.releases);
      const releasedTaskIds = new Set(releaseReceipts.keys());
      const judgeByTask = new Map(evidence.judges);
      const { registryPath } = inboxInputPaths(deps);
      const registryStamp = statStamp(registryPath);
      const registryParse = parseProposalRegistryResult(readFileIfExists(registryPath));
      const liveStamp = statStamp(deps.ledgerPath);
      const projectionPartial = classified.projectionIndeterminate || classified.classifications.some((value) => value.referentUnverified);
      const sourceState = (stamp: string | undefined) => stamp === undefined || stamp.startsWith("unreadable:") ? "unavailable" as const : "observed" as const;
      const census = buildAttentionCensus({
        views: listThreadViews(operatorThreadItems(deps, readPlanSnapshot, classified), threads,
          readReadMarks(readMarksPath(join(deps.inboxRoot, "state")))),
        classifications: classified.classifications,
        taskFacts: new Map(plan.tasks.map((task) => [task.id, { verify: task.verify, repo: task.repo, title: task.title, status: task.status, retirement: task.retirement, dispatchHold: task.dispatch_hold, risk: task.risk }])),
        releasedTaskIds, releaseReceipts, judgeByTask,
        mergedTaskIds: classified.mergedTaskIds,
        dismissalAudit: classified.dismissalAudit,
        sources: {
          plan: planSource?.state === "stale" ? "partial" : "observed", registry: registryParse.kind === "fault" ? "partial" : sourceState(registryStamp), liveLedger: sourceState(liveStamp),
          // Reading every retained rotation proves positive receipts, never absence before the oldest
          // retained file. Until a durable continuity index exists, history cannot certify a zero.
          archiveLedger: evidence.archiveLedger,
          githubProjection: projectionPartial ? "partial" : "observed",
        },
      });
      const builtAt = fixedClock(builtAtMs).iso();
      const source = { state: "fresh" as const, classifiedAt: classified.classifiedAt!, builtAt, verifiedAt: builtAt, ageMs: builtAtMs - classifiedAtMs };
      sendJson(res, 200, { ...census, source, ...(planSource === undefined ? {} : { planSource }) });
    },
  };
}

/** The thread store every inbox thread route and the daemon's responder share. */
export function inboxThreadStorePath(inboxRoot: string): string {
  return join(inboxRoot, "state", "inbox-threads.jsonl");
}

function readThreadsOr500(deps: PanelGraphDeps, res: ServerResponse) {
  const all = readAllThreads({ threadStorePath: inboxThreadStorePath(deps.inboxRoot) });
  if (all.status === "unresolved") {
    sendJson(res, 500, { error: "thread_store_unreadable", detail: all.reason });
    return undefined;
  }
  return all.threads;
}

/** How often a built thread-list view re-warms its classification with no request in flight. */
const INBOX_THREAD_LIST_WARM_MS = 60_000;

export type { ThreadListInbox };

export function inboxClassificationEvidence(classified: Pick<ClassifiedInbox, "projection" | "classifications">): ClassificationEvidence {
  const proposals = classified.classifications.filter(value => value.referentUnverified)
    .sort((a, b) => a.proposalId === b.proposalId ? 0 : a.proposalId < b.proposalId ? -1 : 1)
    .map(value => `${value.proposalId} (${value.referentUnverifiedReason ?? "reason unavailable"})`);
  const tasks = [...classified.projection.values()].filter(value => value.indeterminate).map(value => value.taskId).sort();
  const names = [...proposals, ...tasks];
  if (names.length === 0) return { complete: true };

  const prefix = "the GitHub projection or a proposal referent is indeterminate";
  const shown = names.slice(0, 10);
  while (shown.length > 0) {
    const remaining = names.length - shown.length;
    const overflow = remaining === 0 ? "" : `, and ${remaining} more`;
    const incompleteReason = `${prefix}: ${shown.join(", ")}${overflow}`;
    if (incompleteReason.length <= 1_000) return { complete: false, incompleteReason };
    shown.pop();
  }
  return { complete: false, incompleteReason: `${prefix}: and ${names.length} more` };
}

const slowLaneClassifications = new WeakMap<PanelGraphDeps, { stamp: string; held: ThreadListClassification<ThreadListInbox> | undefined }>();

export function peekSlowLaneClassification(deps: PanelGraphDeps): ThreadListClassification<ThreadListInbox> | undefined {
  const stat = deps.inboxStatFile ?? statStamp;
  const stateDir = join(deps.inboxRoot, "state");
  const { registryPath } = inboxInputPaths(deps);
  const stamp = JSON.stringify([stat(classificationSnapshotPath(stateDir)) ?? null, stat(registryPath) ?? null]);
  const memo = slowLaneClassifications.get(deps);
  if (memo?.stamp === stamp) return memo.held;
  const held = readSlowLaneClassification(stateDir, registryPath);
  slowLaneClassifications.set(deps, { stamp, held });
  return held;
}

function readSlowLaneClassification(stateDir: string, registryPath: string): ThreadListClassification<ThreadListInbox> | undefined {
  const snapshot = readClassificationSnapshot(stateDir);
  const classifiedAtMs = Date.parse(snapshot?.generatedAt ?? "");
  if (snapshot === undefined || !Number.isFinite(classifiedAtMs)) return undefined;
  const proposals = parseProposalRegistry(readFileIfExists(registryPath));
  const classifications = proposals.flatMap((p) => {
    const state = snapshot.states[p.id];
    return state === undefined ? [] : [{ proposalId: p.id, state: state as InboxClassification["state"],
      ...(snapshot.displayOwners?.[p.id] ? { displayOwner: snapshot.displayOwners[p.id] } : {}),
      ...(snapshot.requiresReview?.includes(p.id) || snapshot.restoredForReview?.includes(p.id) ? { requiresReview: true as const } : {}) }];
  });
  const complete = snapshot.complete === true;
  const incompleteReason = complete ? undefined
    : snapshot.incompleteReason ?? (snapshot.complete === undefined ? "the slow lane's snapshot does not record whether its pass saw every input" : "the slow lane's pass did not see every input");
  return { classified: { proposals, classifications }, classifiedAtMs, complete, ...(incompleteReason === undefined ? {} : { incompleteReason }) };
}

interface InboxRead {
  persisted?: PersistedInbox;
  whyMeFeedback?: import("./inbox-why-me.js").WhyMeFeedback;
  snapshotKey?: string;
  attentionCensus?: import("./inbox-responder.js").AttentionCensus;
  dismissalAudit?: import("./inbox-dismissal-audit.js").InboxDismissalAudit;
  proposals: Proposal[];
  classifications: InboxClassification[];
  ledgerLines: LedgerLines;
  mergedTaskIds: ReadonlySet<string>;
  projectionIndeterminate: boolean;
  plan: () => Plan;
  lanes: () => ReturnType<typeof inboxLanes>;
  classifiedAt?: string;
  attentionEvidence?: InboxAttentionEvidence;
}

interface SlowLaneInbox extends InboxRead {
  persisted: PersistedInbox;
  generatedAt: string;
  classified: Pick<ClassifiedInbox, "proposals" | "classifications" | "ledgerLines">;
  /** W1-T13692: the view pages a worker build made for exactly these lanes, as of the read's `generatedAt`; else undefined. */
  builtPages: (lanes: ReturnType<typeof inboxLanes>) => InboxBuiltPage[] | undefined;
}

/** W1-T13692: how long reads build in place after an off-loop build fails, before the next one is tried. */
export const INBOX_BUILD_RETRY_MS = 30_000;

/** W1-T13692: what names one inbox read: its root, the source it must come from, and the scope its lanes carry. */
export interface InboxBuildInput {
  inboxRoot: string;
  identity?: InboxSourceIdentity;
  scope?: { repository?: string; instance?: string };
  /** The stamp of the read the caller already holds; a worker that reads the same stamp sends no read back. */
  knownStamp?: string;
}
type BuiltLanes = { key: string; built: ReturnType<typeof inboxLanes> };
/** One inbox view page as inbox-view.ts's InboxViewBody, named here by shape: panel-graph never imports inbox-view (no-circular). */
export interface InboxBuiltPage { key: string; data: unknown; sources: unknown[] }
/** What one build made; `stamp` is the persisted file's stamp it read, and `persisted` is absent when unchanged or unusable. */
export interface InboxBuildParts {
  stamp: string | undefined;
  /** False when the file is absent or names another source, so there is no read. */
  usable: boolean;
  persisted?: PersistedInbox;
  lanes?: BuiltLanes;
  pages?: InboxBuiltPage[];
}
export type InboxBuildOutcome = ({ ok: true } & InboxBuildParts) | { ok: false; reason: string };

/** The two stores a lanes build reads, by stamp: either changing invalidates the lanes. */
function inboxLanesKey(stateDir: string): string {
  return JSON.stringify([statStamp(plainStorePath(stateDir)) ?? null, statStamp(fleetLaneStorePath(stateDir)) ?? null]);
}

function inboxSourceMatches(identity: InboxSourceIdentity | undefined, persisted: PersistedInbox | undefined): boolean {
  return !identity || Object.entries(identity).every(([key, value]) => persisted?.sourceIdentity?.[key as keyof InboxSourceIdentity] === value);
}

/** One read's shared parts: every deps naming this inbox answers from the same parse, lanes and pages. */
interface InboxShared {
  persisted: PersistedInbox;
  classified: SlowLaneInbox["classified"];
  mergedTaskIds: ReadonlySet<string>;
  lanes?: BuiltLanes;
  pages?: { lanes: ReturnType<typeof inboxLanes>; bodies: InboxBuiltPage[] };
  views: WeakMap<PanelGraphDeps, SlowLaneInbox>;
}
interface InboxSlot {
  /** The persisted file's stamp `shared` was read at; `shared` is undefined there when the file was absent or unusable. */
  stamp?: string;
  read: boolean;
  shared?: InboxShared;
  building?: Promise<void>;
  /** Bumped by every install, so a build that started before an in-place install never overwrites it. */
  installs: number;
  failedAtMs?: number;
}
const inboxSlots = new Map<string, InboxSlot>();
/** A process names a few inboxes (core and each instance); a test process names one per fixture, so the oldest go. */
const INBOX_SLOTS_HELD = 16;

function inboxBuildInputOf(deps: PanelGraphDeps): InboxBuildInput {
  const scope = deps.inboxSourceIdentity ?? deps.inboxAuditScope;
  return { inboxRoot: deps.inboxRoot, ...(deps.inboxSourceIdentity ? { identity: deps.inboxSourceIdentity } : {}), ...(scope ? { scope } : {}) };
}

function inboxSlotOf(input: InboxBuildInput): InboxSlot {
  const key = JSON.stringify([input.inboxRoot, input.identity ?? null, input.scope ?? null]);
  let slot = inboxSlots.get(key);
  if (!slot) {
    inboxSlots.set(key, slot = { read: false, installs: 0 });
    for (const oldest of inboxSlots.keys()) if (inboxSlots.size > INBOX_SLOTS_HELD) inboxSlots.delete(oldest);
  }
  return slot;
}

function inboxSharedOf(persisted: PersistedInbox): InboxShared {
  const ledgerLines = Object.defineProperty([...persisted.ledgerRows], "torn", { value: 0 }) as LedgerLines;
  const classified = { proposals: persisted.proposals, classifications: persisted.classifications, ledgerLines, ...(persisted.stores ? { stores: persisted.stores } : {}) };
  return { persisted, classified, mergedTaskIds: new Set(persisted.mergedTaskIds), views: new WeakMap() };
}

/**
 * W1-T13692: one inbox read's whole build, run on the inbox build worker (or in place): the persisted file's parse, its
 * source check and its lanes. The caller adds the view pages, which live in inbox-view.ts.
 */
export function buildSlowLaneInbox(input: InboxBuildInput): InboxBuildParts {
  const stateDir = join(input.inboxRoot, "state");
  const stamp = statStamp(persistedInboxPath(stateDir));
  const lanesKey = inboxLanesKey(stateDir);
  const persisted = stamp === undefined ? undefined : readPersistedInbox(stateDir);
  if (!persisted || !inboxSourceMatches(input.identity, persisted)) return { stamp, usable: false };
  const lanes = { key: lanesKey, built: inboxLanes(inboxSharedOf(persisted).classified, input.inboxRoot, { content: persisted, scope: input.scope }) };
  return { stamp, usable: true, persisted, lanes };
}

function installInbox(slot: InboxSlot, stamp: string | undefined, persisted: PersistedInbox | undefined): void {
  slot.stamp = stamp;
  slot.read = true;
  slot.shared = persisted ? inboxSharedOf(persisted) : undefined;
  slot.installs++;
}

function inboxBuildFailed(slot: InboxSlot, deps: PanelGraphDeps, reason: string): void {
  slot.failedAtMs = (deps.inboxClock ?? systemClock).now();
  deps.logProjection?.("serve.inbox_build_failed", { inboxRoot: deps.inboxRoot, reason, retryInMs: INBOX_BUILD_RETRY_MS });
}

/** Start one off-loop build for a slot; N reads while it runs start none. The result is installed only over what it replaces. */
function startInboxBuild(slot: InboxSlot, deps: PanelGraphDeps, input: InboxBuildInput): void {
  if (slot.building) return;
  const installs = slot.installs;
  const build = deps.inboxBuild ?? buildInboxInWorker;
  let resolveBuild!: (outcome: InboxBuildOutcome | Promise<InboxBuildOutcome>) => void;
  const promise = new Promise<InboxBuildOutcome>(resolve => { resolveBuild = resolve; });
  slot.building = promise.then((outcome) => {
    slot.building = undefined;
    if (!outcome.ok) return inboxBuildFailed(slot, deps, outcome.reason);
    if (slot.installs !== installs) return;
    slot.failedAtMs = undefined;
    if (!outcome.usable) return installInbox(slot, outcome.stamp, undefined);
    // No read back means the worker read the stamp this slot holds (knownStamp), so only the lanes and pages are new.
    if (outcome.persisted && (outcome.stamp !== slot.stamp || !slot.shared)) installInbox(slot, outcome.stamp, outcome.persisted);
    const shared = slot.shared;
    if (shared && outcome.lanes) {
      shared.lanes = outcome.lanes;
      if (outcome.pages) shared.pages = { lanes: outcome.lanes.built, bodies: outcome.pages };
    }
  }, (error: unknown) => {
    slot.building = undefined;
    inboxBuildFailed(slot, deps, String((error as Error)?.message ?? error));
  });
  try { resolveBuild(build({ ...input, ...(slot.shared && slot.stamp !== undefined ? { knownStamp: slot.stamp } : {}) })); }
  catch (error) { resolveBuild({ ok: false, reason: String((error as Error)?.message ?? error) }); }
}

/**
 * W1-T5897: what serve's main thread answers every inbox read from, re-read only when its file changes; undefined until
 * one is persisted. W1-T13692: every deps naming one inbox shares one read; with `inboxBuildOffLoop`, a changed file is
 * built on a worker while reads answer from the previous read. A read with no previous read, an `inPlace` read
 * (serve's boot read) and every read within {@link INBOX_BUILD_RETRY_MS} of a failed build are built in place.
 */
export function readSlowLaneInbox(deps: PanelGraphDeps, opts: { inPlace?: boolean } = {}): SlowLaneInbox | undefined {
  const stateDir = join(deps.inboxRoot, "state");
  const stamp = (deps.inboxStatFile ?? statStamp)(persistedInboxPath(stateDir));
  const input = inboxBuildInputOf(deps);
  const slot = inboxSlotOf(input);
  const clock = deps.inboxClock ?? systemClock;
  const offLoop = deps.inboxBuildOffLoop === true && opts.inPlace !== true && slot.shared !== undefined &&
    (slot.failedAtMs === undefined || clock.now() - slot.failedAtMs >= INBOX_BUILD_RETRY_MS);
  if (slot.read && slot.stamp === stamp && stamp !== undefined) return slowLaneInboxView(slot, deps);
  if (offLoop && stamp !== undefined) {
    startInboxBuild(slot, deps, input);
    return slowLaneInboxView(slot, deps);
  }
  const persisted = stamp === undefined ? undefined : readPersistedInbox(stateDir);
  installInbox(slot, stamp, persisted && inboxSourceMatches(deps.inboxSourceIdentity, persisted) ? persisted : undefined);
  return slowLaneInboxView(slot, deps);
}

/** PRIMARY CONTROL: the longest a read waits for a running renewal, inside the Console's 5 s read timeout. */
export const INBOX_RENEWAL_WAIT_MS = 4_000;

/** What a read is told when its wait ended before the renewal did: late, not failed, so a reader says so and reads again. */
export const INBOX_RENEWING = { error: "inbox_snapshot_pending", detail: "The Inbox is being renewed after a quiet stretch; read again in a few seconds." } as const;

/** Whether a newer Inbox file is being built right now. */
export function inboxRenewing(deps: PanelGraphDeps): boolean {
  return inboxSlotOf(inboxBuildInputOf(deps)).building !== undefined;
}

/**
 * W1-T18573: only a read renews serve's held copy, so after a quiet stretch the first read found one past
 * {@link INBOX_STALE_AFTER_MS} and was refused, although the slow lane had kept the file current. When the held copy is
 * too old and a newer file is already being built, this settles once that build has; undefined when there is nothing to
 * wait for. The caller judges the age afterwards as before, so a file that is itself too old is still refused.
 */
export function renewLateInbox(deps: PanelGraphDeps, waitMs = INBOX_RENEWAL_WAIT_MS): Promise<void> | undefined {
  if (!deps.inboxFromSlowLane) return undefined;
  const held = readSlowLaneInbox(deps);
  const building = inboxSlotOf(inboxBuildInputOf(deps)).building;
  if (!held || !building || (deps.inboxClock ?? systemClock).now() - Date.parse(held.generatedAt) <= INBOX_STALE_AFTER_MS) return undefined;
  return new Promise((resolve) => {
    const bound = setTimeout(resolve, waitMs);
    void building.then(() => { clearTimeout(bound); resolve(); });
  });
}

/** One deps' view of a slot's shared read: the shared parse, lanes and pages, with this deps' own plan reader. */
function slowLaneInboxView(slot: InboxSlot, deps: PanelGraphDeps): SlowLaneInbox | undefined {
  const shared = slot.shared;
  if (!shared) return undefined;
  const held = shared.views.get(deps);
  if (held) return held;
  const { persisted, classified } = shared;
  const scope = deps.inboxSourceIdentity ?? deps.inboxAuditScope;
  const view: SlowLaneInbox = {
    ...classified, classified, persisted, generatedAt: persisted.generatedAt, classifiedAt: persisted.generatedAt,
    snapshotKey: persisted.snapshotKey, attentionCensus: persisted.attentionCensus, whyMeFeedback: persisted.whyMeFeedback,
    attentionEvidence: persisted.attentionEvidence,
    dismissalAudit: persisted.dismissalAudit,
    mergedTaskIds: shared.mergedTaskIds, projectionIndeterminate: persisted.projectionIndeterminate,
    plan: () => deps.readPlanSnapshot?.() ?? loadPlan(deps.planPath),
    lanes: () => {
      // An operator write moves a lane store and must show at once, so a moved store rebuilds the lanes here, as before.
      const key = inboxLanesKey(join(deps.inboxRoot, "state"));
      if (shared.lanes?.key !== key) shared.lanes = { key, built: inboxLanes(classified, deps.inboxRoot, { content: persisted, scope }) };
      return shared.lanes.built;
    },
    builtPages: (lanes) => shared.pages?.lanes === lanes ? shared.pages.bodies : undefined,
  };
  shared.views.set(deps, view);
  return view;
}

const INBOX_BUILD_WORKER_KIND = "remudero-inbox-build" as const;
/** The worker's module, inbox-view.ts beside this one: panel-graph never imports it, since it imports panel-graph (no-circular). */
const inboxBuildWorkerUrl = (): URL => bundledWorkerUrl(new URL("./inbox-view.ts", import.meta.url));

/** A worker's three messages for one build: the read, then its lanes, then its pages, so no one message holds them all. */
export type InboxBuildMessage =
  | { id: number; part: "read"; stamp: string | undefined; usable: boolean; persisted?: PersistedInbox }
  | { id: number; part: "lanes"; lanes?: BuiltLanes }
  | { id: number; part: "pages"; pages?: InboxBuiltPage[] }
  | { id: number; part: "error"; reason: string };

interface InboxBuildWorker { build(input: InboxBuildInput): Promise<InboxBuildOutcome>; stop(): void }

/** W1-T13692: one persistent inbox build worker, spawned on first use and respawned after it dies; every build settles once. */
export function startInboxBuildWorker(options: { workerUrl?: URL } = {}): InboxBuildWorker {
  let worker: Worker | undefined;
  let nextId = 1;
  const pending = new Map<number, { parts: Partial<InboxBuildParts>; settle: (outcome: InboxBuildOutcome) => void }>();
  const failAll = (from: Worker | undefined, reason: string): void => {
    if (from !== worker) return;
    for (const { settle } of pending.values()) settle({ ok: false, reason });
    pending.clear();
    worker = undefined;
  };
  const track = (): void => void (pending.size > 0 ? worker?.ref() : worker?.unref());
  const ensure = (): Worker => {
    if (worker) return worker;
    const spawned = new Worker(options.workerUrl ?? inboxBuildWorkerUrl(), {
      name: threadName("inboxBuild"), workerData: { kind: INBOX_BUILD_WORKER_KIND }, env: SHARE_ENV,
    });
    spawned.on("message", (msg: InboxBuildMessage) => {
      const held = pending.get(msg.id);
      if (!held) return;
      if (msg.part === "read") Object.assign(held.parts, { stamp: msg.stamp, usable: msg.usable, ...(msg.persisted ? { persisted: msg.persisted } : {}) });
      else if (msg.part === "lanes") { if (msg.lanes) held.parts.lanes = msg.lanes; }
      if (msg.part !== "error" && msg.part !== "pages") return;
      pending.delete(msg.id);
      track();
      if (msg.part === "error") return held.settle({ ok: false, reason: msg.reason });
      held.settle({ ok: true, stamp: held.parts.stamp, usable: held.parts.usable === true, ...held.parts, ...(msg.pages ? { pages: msg.pages } : {}) });
    });
    spawned.on("error", (error) => failAll(spawned, `inbox build worker failed: ${String(error?.message ?? error)}`));
    spawned.on("exit", (code) => failAll(spawned, `inbox build worker exited with code ${code}`));
    spawned.unref();
    worker = spawned;
    return spawned;
  };
  return {
    build: (input) => new Promise((settle) => {
      let target: Worker;
      try { target = ensure(); }
      catch (error) { settle({ ok: false, reason: `inbox build worker could not start: ${String((error as Error)?.message ?? error)}` }); return; }
      const id = nextId++;
      pending.set(id, { parts: {}, settle });
      track();
      target.postMessage({ id, input });
    }),
    stop: () => {
      const running = worker;
      failAll(running, "inbox build worker stopped");
      void running?.terminate();
    },
  };
}

let sharedInboxBuildWorker: InboxBuildWorker | undefined;
/** W1-T13692: the default off-loop build: this process's one inbox build worker. */
export function buildInboxInWorker(input: InboxBuildInput): Promise<InboxBuildOutcome> {
  return (sharedInboxBuildWorker ??= startInboxBuildWorker()).build(input);
}

async function inboxRead(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Promise<InboxRead | undefined> {
  if (deps.inboxFromSlowLane) return readSlowLaneInbox(deps);
  const classified = await classifyAllProposalsSliced(deps, readPlanSnapshot);
  const projection = [...classified.projection.values()];
  const held = peekClassifiedInboxStamped(deps);
  return {
    ...classified, plan: () => classified.plan, lanes: () => inboxLanes(classified, deps.inboxRoot),
    classifiedAt: fixedClock(held?.classifiedAtMs ?? systemClock.now()).iso(),
    mergedTaskIds: new Set([...classified.projection].filter(([, value]) => value.merged).map(([id]) => id)), projectionIndeterminate: projection.some((value) => value.indeterminate === true),
  };
}

function inboxNotReady(res: ServerResponse): void {
  res.setHeader("retry-after", "5");
  sendJson(res, 503, { error: "inbox_not_ready", detail: "serve's slow lane has not persisted an inbox classification yet" });
}

/** The persisted classification as the thread list's evidence: `classify` lands only one inside its freshness budget (W1-T5269). */
function slowLaneThreadList(deps: PanelGraphDeps): { classify: () => Promise<ThreadListClassification<ThreadListInbox>>; peek: () => ThreadListClassification<ThreadListInbox> | undefined } {
  const clock = deps.inboxClock ?? systemClock;
  const peek = (): ThreadListClassification<ThreadListInbox> | undefined => {
    const read = readSlowLaneInbox(deps);
    if (read === undefined) return undefined;
    const { complete, incompleteReason } = read.persisted;
    return { classified: read.classified, classifiedAtMs: Date.parse(read.generatedAt), complete, ...(incompleteReason === undefined ? {} : { incompleteReason }) };
  };
  return {
    peek,
    classify: async () => {
      let held = peek();
      if (held && clock.now() - held.classifiedAtMs > INBOX_STALE_AFTER_MS) {
        const building = inboxSlotOf(inboxBuildInputOf(deps)).building;
        if (building) {
          // A newer persisted snapshot is already being loaded. The view still caps the request's wait.
          await building;
          held = peek();
        }
      }
      if (held === undefined) throw new Error("serve's slow lane has not persisted an inbox classification yet");
      if (clock.now() - held.classifiedAtMs > INBOX_STALE_AFTER_MS) throw new Error(`the slow lane's classification of ${fixedClock(held.classifiedAtMs).iso()} is past its ${INBOX_STALE_AFTER_MS} ms budget`);
      return held;
    },
  };
}

/** The thread list's seams: the classifier, and the newer of this serve's and the slow lane's (W1-T5886) held classification. */
export function inboxThreadListSources(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): ThreadListSources<ThreadListInbox> {
  const stamped = (classified: ClassifiedInbox, fallbackMs: number): ThreadListClassification<ThreadListInbox> => {
    const held = peekClassifiedInboxStamped(deps);
    // The memo may hand back a ledger-refreshed copy of the held result; the proposals array is the shared identity.
    const classifiedAtMs = held !== undefined && held.result.proposals === classified.proposals ? held.classifiedAtMs : fallbackMs;
    return { classified, classifiedAtMs, ...inboxClassificationEvidence(classified) };
  };
  let reportedAtMs: number | undefined;
  let reportedFailure: string | undefined;
  return {
    now: () => (deps.inboxClock ?? systemClock).now(),
    classify: async () => stamped(await classifyAllProposalsSliced(deps, readPlanSnapshot), systemClock.now()),
    ...(deps.inboxFromSlowLane ? slowLaneThreadList(deps) : {}),
    peek: () => {
      const held = peekClassifiedInboxStamped(deps);
      const own = held === undefined ? undefined : stamped(held.result, held.classifiedAtMs);
      const slowLane = peekSlowLaneClassification(deps);
      if (own === undefined) return slowLane;
      return slowLane !== undefined && slowLane.classifiedAtMs > own.classifiedAtMs ? slowLane : own;
    },
    readThreads: () => readAllThreads({ threadStorePath: inboxThreadStorePath(deps.inboxRoot) }),
    readMarks: () => readReadMarks(readMarksPath(join(deps.inboxRoot, "state"))),
    items: (classified) => operatorThreadItems(deps, readPlanSnapshot, classified),
    inputsKey: () => statStamp(plainStorePath(join(deps.inboxRoot, "state"))) ?? "absent",
    report: (settled: ThreadListRefreshSettled) => {
      if (settled.outcome === "failed") {
        if (settled.error !== reportedFailure) deps.logProjection?.("inbox.thread_list_classification_failed", { error: settled.error, ms: settled.ms });
        reportedFailure = settled.error;
      } else if (settled.classifiedAtMs !== reportedAtMs) {
        reportedAtMs = settled.classifiedAtMs;
        reportedFailure = undefined;
        deps.logProjection?.("inbox.thread_list_classified", { ms: settled.ms, classifiedAt: fixedClock(settled.classifiedAtMs).iso() });
      }
    },
  };
}

/** GET /v1/inbox/threads: headline, latest message preview, waiting-on, activity, count and unread;
 * waiting-on-you first. W1-T5269: read the maintained projection, never await fleet classification.
 * Legacy `{ threads }` requires source-verified fresh rows; stale rows require `?qualified=1`
 * with source qualification. Otherwise 503, so old clients cannot mistake stale rows for fresh. */
export function buildInboxThreadsRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan, opts: { waitMs?: number; warm?: boolean } = {}): Route {
  const view = createInboxThreadListView(inboxThreadListSources(deps, readPlanSnapshot), opts.waitMs === undefined ? {} : { waitMs: opts.waitMs });
  // Keep construction inert: build-time classification hung a coverage shard without any request.
  // Arm warming on the first read; warm failures surface on the next read rather than crashing.
  let warmArmed = opts.warm === false;
  return {
    method: "GET",
    path: "/v1/inbox/threads",
    scope: "read",
    handler: async (req, res, ctx) => {
      if (!warmArmed) {
        warmArmed = true;
        setInterval(() => void warmInboxThreadListView(view), INBOX_THREAD_LIST_WARM_MS).unref();
      }
      if (refusePlanSourceUnavailable(deps, res)) return;
      const read = await readInboxThreadListView(view);
      const params = new URL(req.url ?? "/", "http://localhost").searchParams;
      if (read.kind === "ok" || read.kind === "stale" && params.get("qualified") === "1") {
        const body = withPlanSource(deps, { threads: read.threads, source: read.source });
        if (params.has("limit") || params.has("cursor")) {
          const scope = ctx.params?.inboxThreadRepository === undefined ? {} : {
            repository: ctx.params.inboxThreadRepository, instance: ctx.params.inboxThreadInstance, contract: ctx.params.inboxThreadContract,
          };
          const page = pageInboxThreads({ ...body, ...scope }, read.threadListKey, params);
          sendJson(res, page.status, page.body);
        } else sendJson(res, 200, body);
      } else if (read.kind === "stale") {
        res.setHeader("retry-after", "1");
        sendJson(res, 503, { error: "inbox_threads_stale", detail: "the thread list is being refreshed; its rows are not source-verified", source: read.source });
      } else if (read.code === "thread_store_unreadable") {
        sendJson(res, 500, { error: "thread_store_unreadable", detail: read.detail });
      } else {
        res.setHeader("retry-after", "1");
        sendJson(res, 503, { error: `inbox_threads_${read.code}`, detail: read.detail });
      }
    },
  };
}

/** GET /v1/inbox/thread?id=<threadId> — one thread's messages, oldest first, with the raw summary
 *  as `details`. */
export function buildInboxThreadRoute(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route {
  return {
    method: "GET",
    path: "/v1/inbox/thread",
    scope: "read",
    handler: async (req, res) => {
      const threadId = new URL(req.url ?? "/", "http://localhost").searchParams.get("id") ?? "";
      const proposalId = proposalIdOfThread(threadId);
      if (refusePlanSourceUnavailable(deps, res)) return;
      const classified = await inboxRead(deps, readPlanSnapshot);
      if (!classified) return void inboxNotReady(res);
      const item = proposalId ? operatorThreadItems(deps, readPlanSnapshot, classified).find((i) => i.proposalId === proposalId) : undefined;
      if (!item) {
        sendJson(res, 404, { error: "not_found", detail: `no inbox thread "${threadId}"` });
        return;
      }
      const threads = readThreadsOr500(deps, res);
      if (!threads) return;
      const marks = readReadMarks(readMarksPath(join(deps.inboxRoot, "state")));
      sendJson(res, 200, threadDetailView(item, threads, marks));
    },
  };
}

interface ThreadReplyInput {
  threadId: string;
  text: string;
  intentId?: string;
}

function validateThreadReply(body: unknown): { error: string } | ThreadReplyInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.threadId !== "string" || !proposalIdOfThread(body.threadId)) return { error: "threadId must name an inbox thread" };
  if (typeof body.text !== "string" || !body.text.trim()) return { error: "text is required" };
  if (body.text.length > 4000) return { error: "text must be 4000 characters or fewer" };
  if (body.intentId !== undefined && (typeof body.intentId !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(body.intentId))) {
    return { error: "intentId must be 8-128 ASCII identifier characters" };
  }
  return { threadId: body.threadId, text: body.text.trim(), intentId: body.intentId as string | undefined };
}

/** The operator's display name the console passes (audit only, never an authorisation input). */
function operatorName(req: IncomingMessage): string | undefined {
  const raw = req.headers["x-remudero-operator"];
  const name = typeof raw === "string" ? raw.trim() : "";
  return name && name.length <= 80 && /^[\x20-\x7e]+$/.test(name) ? name : undefined;
}

/** A duplicate needs positive evidence before it can skip or repair an audit. The live file is
 * checked first; older rotations are capped, and an incomplete read returns unknown rather than
 * risking duplicate audit credit. An offline reconciliation can use the durable reply id. */
export function inboxReplyAuditState(ledgerPath: string, replyId: string, messageTs?: number): "recorded" | "absent" | "unverified" {
  if (basename(ledgerPath) !== LEDGER_FILENAME) return "unverified";
  try {
    // ledger-read-intent: live — fast positive control before the bounded archive union.
    const live = readLedgerLines(ledgerPath);
    if (live.some((row) => row.step === "inbox.thread_replied" && row.reply_id === replyId)) return "recorded";
    if (live.torn > 0) return "unverified";
    const maxRotations = 24;
    const rotated = readLedgerUnionRecordsSync(dirname(ledgerPath), {
      pattern: new RegExp(replyId), step: "inbox.thread_replied", liveFirst: true,
      order: "newest-first", maxRotations, dedupe: false,
    });
    if (rotated.rows.some((row) => row.reply_id === replyId)) return "recorded";
    const oldestRead = rotated.archiveFiles[rotated.archiveCount - maxRotations];
    const oldestStamp = oldestRead ? rotationStampIso(basename(oldestRead)) : undefined;
    const unseenCouldContainReply = rotated.archiveCount > maxRotations &&
      !(oldestStamp && messageTs !== undefined && Date.parse(oldestStamp) < messageTs);
    if (unseenCouldContainReply || rotated.unread.length > 0 || rotated.unclassified.length > 0 || rotated.torn > 0) {
      return "unverified";
    }
    return "absent";
  } catch {
    // An unreadable audit corpus cannot establish absence; no repair write may risk double credit.
    return "unverified";
  }
}

/** POST /v1/inbox/thread/reply — the operator writes on a thread. LOW: it only adds a message; the
 *  daemon's responder decides what the reply means and may itself take only reversible actions. */
export function buildInboxThreadReplyRoute(deps: PanelGraphDeps): Route {
  return buildInboxVerbRoute("reply", deps);
}

interface ThreadReadInput {
  threadId: string;
  seq: number;
}

function validateThreadRead(body: unknown): { error: string } | ThreadReadInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.threadId !== "string" || !proposalIdOfThread(body.threadId)) return { error: "threadId must name an inbox thread" };
  if (typeof body.seq !== "number" || !Number.isInteger(body.seq) || body.seq < 0) return { error: "seq must be a whole number" };
  return { threadId: body.threadId, seq: body.seq };
}

/** POST /v1/inbox/thread/read — mark a thread read up to `seq`. LOW: bookkeeping only. */
export function buildInboxThreadReadRoute(deps: PanelGraphDeps): Route {
  return {
    method: "POST",
    path: "/v1/inbox/thread/read",
    scope: "write",
    // W1-T404: LOW — a read mark; changes nothing but the unread flag.
    tier: "low",
    handler: jsonAction(validateThreadRead, async (input, _req, res) => {
      const proposalId = proposalIdOfThread(input.threadId)!;
      await renewLateInbox(deps);
      let classified: ThreadListInbox;
      if (deps.inboxFromSlowLane) {
        const read = await inboxRead(deps);
        const qualified = qualifyMaintainedInbox(deps);
        if (qualified && "status" in qualified) { sendJson(res, qualified.status, qualified.body); return; }
        // Bind bookkeeping to the exact maintained evidence captured above, including a source change during qualification.
        if (!read || !qualified || read.snapshotKey !== qualified.key) {
          sendJson(res, 503, { error: "inbox_snapshot_pending", detail: "The maintained Inbox evidence changed; retry after it is qualified." });
          return;
        }
        const expected = deps.inboxSourceIdentity ?? deps.inboxAuditScope;
        const captured = read.persisted?.snapshotScope;
        if (!expected || captured?.instance !== expected.instance || captured.repository !== expected.repository || captured.root !== deps.inboxRoot) {
          sendJson(res, 503, { error: "inbox_snapshot_pending", detail: "The maintained Inbox evidence has no matching source scope." });
          return;
        }
        classified = read;
      } else {
        const state = inboxClassifyState(deps);
        classified = classifyInboxFingerprint(deps, state, await inboxFingerprintSliced(deps, state));
      }
      const item = operatorThreadItems(deps, undefined, classified).find((candidate) => candidate.proposalId === proposalId);
      if (!item || deps.inboxFromSlowLane && item.state === "retired") {
        sendJson(res, 404, { error: "not_found", detail: "operator inbox thread is unavailable" });
        return;
      }
      const threads = readThreadsOr500(deps, res);
      if (!threads) return;
      // The newest message by seq: events are ordered by time, so the last one shown need not hold the highest seq.
      const lastSeq = Math.max(0, ...threadDetailView(item, threads, {}).messages.map((message) => message.seq));
      if (input.seq > lastSeq) {
        sendJson(res, 409, { error: "seq_ahead", detail: "read mark exceeds the last observed message" });
        return;
      }
      markThreadRead(readMarksPath(join(deps.inboxRoot, "state")), input.threadId, input.seq);
      sendJson(res, 200, { ok: true });
    }),
  };
}

// Write-token approve/reframe hand-offs (W1-T193, MASTER-PLAN P25 ii-iii).

/** Detached, unref'd real CLI hand-off: approve/reframe's push/PR/CI/review pipeline takes minutes.
 * HTTP confirms only the hand-off; console polling discovers the resulting PR. */
export interface RatifyCliGateway {
  /** Available only with the owned fresh-source runner; never falls back to an unowned child. */
  improvement?(target: { operationId: string; stateDir: string; repoRoot: string }): Promise<RatifyCliHandoff>;
  /** W1-T10823: ONE typed `rmd plan` run against a verified managed target checkout (`--repo-root`). Same owned runner. */
  productPlan?(target: RatifyProductPlanTarget): Promise<RatifyCliHandoff>;
  approve(proposalId: string): void;
  /** W1-T18376: ONE `rmd approve --each` over several ids, with the owned runner; each id gets its own `ratify.cli_*` rows. */
  approveEach?(proposalIds: readonly string[]): Promise<void>;
  /** W1-T17679: the approve route queues a daemon job; serve spawns nothing. */
  queueApproval?(proposalId: string): ApprovalJobQueued;
  reframe(proposalId: string, feedback: string, input?: InboxInputReference): void;
}

export type RatifyCliHandoff = { outcome: "queued" | "refused" | "unknown" };

/** The ledger task id of a product plan hand-off: its `ratify.cli_*` rows carry exactly this, so the durable operation correlates. */
export const ratifyProductPlanTaskId = (operationId: string) => `product-plan:${operationId}`;
/** PRIMARY CONTROL: a transport quota on the one brief argument; it grants no spend or planning authority. */
export const RATIFY_PRODUCT_PLAN_BRIEF_BYTES = 64 * 1024;
export interface RatifyProductPlanTarget { operationId: string; mode: "create" | "clarify"; brief: string; repoRoot: string }

/** The fleet lane's decision store for display. A store that cannot be read shows the ledger's rows
 *  alone rather than failing the whole inbox; the lane itself refuses to act on such a store. */
export function fleetLaneStoreForDisplay(stateDir: string): ReturnType<typeof readFleetLaneStore> {
  try {
    return readFleetLaneStore(stateDir);
  } catch {
    // deliberate: this is a read-only view; an unreadable store falls back to the live ledger's rows.
    return {};
  }
}

export { APPROVAL_JOBS_DIR, approvalJobInFlight, approvalJobsWaiting, publishApprovalJob, queueApprovalJob, queuedJobPath, readApprovalJob, runningJobPath, type ApprovalJob, type ApprovalJobQueued } from "./approval-jobs.js";

export type RatifyCliTree = {
  ledgerPath: string;
  causalScope?: InboxCausalScope;
  freshTree: <T>(action: (tree: { path: string; sha: string }) => Promise<T>) => Promise<T>;
  spawn?: typeof spawn;
  /** W1-T18553: readies the prebuilt entry the child at `treePath` starts from. Absent, or on any miss: it starts from source. */
  mainEntry?: (treePath: string) => Promise<PreparedMainEntry>;
};
/** W1-T18553: the hand-offs whose verb bin/rmd starts from the prebuilt entry. */
const PREBUILT_VERBS: ReadonlySet<string> = new Set(["approve", "reframe"]);

export interface RatifyCliHandle extends RatifyCliGateway {
  approve(proposalId: string): Promise<void> | undefined;
  reframe(proposalId: string, feedback: string, input?: InboxInputReference): Promise<void | RatifyCliHandoff> | undefined;
  inFlight(proposalId: string): boolean;
}

/** Real {@link RatifyCliGateway}: spawns `bin/rmd`, output appended to a per-call log under `<logDir>`. W1-T9065: with
 *  `seams` it spawns from a clean tree at the fetched origin/main (run-task.ts's freshOriginMainTreeRunner) with
 *  `RMD_SELF_SYNC_DONE=1`, true there and not a bypass; each hand-off's fate is a ledger row and its promise never rejects. */
export function ratifyCliGateway(repoRoot: string, logDir: string, seams?: RatifyCliTree): RatifyCliHandle {
  const rmdBin = join(repoRoot, "bin", "rmd");
  const openLog = (label: string) => {
    mkdirSync(logDir, { recursive: true });
    // A proposal id can hold a path (`symbol-no-caller:src/lib/retro.ts:x`); the log name must stay one file.
    const name = `${label.replace(/[^\w.-]+/g, "_")}-${Date.now()}.log`;
    return { name, fd: openSync(join(logDir, name), "a") };
  };
  const spawnDetached = (args: string[], label: string) => {
    const log = openLog(label);
    try {
      const child = spawn(rmdBin, args, { cwd: repoRoot, detached: true, stdio: ["ignore", log.fd, log.fd], env: { ...process.env, [COPIED_GH_TOKEN_ENV]: "1" } });
      // W1-T20369: nothing waits for this child, so a failed start is said where its output would have been.
      child.once("error", (error) => appendFileSync(join(logDir, log.name), `could not start ${args[0]}: ${error.message}\n`));
      child.unref();
    } finally {
      closeSync(log.fd);
    }
  };
  const running = new Map<string, number>();
  const handOff = (s: RatifyCliTree, named: string | readonly string[], args: string[], label: string): Promise<RatifyCliHandoff> => {
    const proposalIds = typeof named === "string" ? [named] : named;
    for (const id of proposalIds) running.set(id, (running.get(id) ?? 0) + 1);
    const record = (step: string, extra: Record<string, unknown>) => {
      for (const id of proposalIds) {
        try {
          appendPanelLedger(s.ledgerPath, step, id, "ratify-gateway", { verb: args[0], ...extra });
        } catch (err) {
          process.stderr.write(`${JSON.stringify({ step, task_id: id, verb: args[0], ...extra, ledger_error: String(err) })}\n`);
        }
      }
    };
    const runChild = (tree: { path: string; sha: string }): Promise<RatifyCliHandoff> =>
      s.mainEntry && PREBUILT_VERBS.has(args[0]!) ? s.mainEntry(tree.path).then((entry) => startChild(tree, entry)) : startChild(tree);
    const startChild = (tree: { path: string; sha: string }, entry?: PreparedMainEntry) => new Promise<RatifyCliHandoff>((resolve, reject) => {
      const sourceArgs = entry?.source && entry.lookup.outcome !== "miss" ? ["--main-entry-source", JSON.stringify(entry.source)] : [];
      const entryFields = entry ? { entry: entry.lookup.outcome === "miss" ? entry.lookup.reason : `store-${entry.lookup.outcome}`, entry_waited_ms: entry.waitedMs ?? 0 } : {};
      const log = openLog(label);
      let child: ReturnType<typeof spawn>;
      try {
        child = (s.spawn ?? spawn)(join(tree.path, "bin", "rmd"), [...sourceArgs, ...args], {
          cwd: tree.path, detached: true, stdio: ["ignore", log.fd, log.fd], env: { ...process.env, RMD_SELF_SYNC_DONE: "1", [COPIED_GH_TOKEN_ENV]: "1" },
        });
      } finally {
        closeSync(log.fd);
      }
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        record("ratify.cli_exited", { code, signal, log: log.name, sha: tree.sha });
        resolve({ outcome: code === 0 && !signal ? "queued" : "refused" });
      });
      if (child.pid !== undefined) record("ratify.cli_started", { pid: child.pid, log: log.name, sha: tree.sha, ...entryFields });
      child.unref();
    });
    return s.freshTree(runChild)
      .catch((err: unknown): RatifyCliHandoff => {
        record("ratify.handoff_failed", { reason: String((err as Error)?.message ?? err) });
        return { outcome: "unknown" };
      })
      .finally(() => {
        for (const id of proposalIds) {
          const left = (running.get(id) ?? 1) - 1;
          if (left > 0) running.set(id, left);
          else running.delete(id);
        }
      });
  };
  return {
    ...(seams ? { improvement(target: { operationId: string; stateDir: string; repoRoot: string }) {
      if (!/^[a-f0-9]{64}$/.test(target.operationId) || !isAbsolute(target.stateDir) || !isAbsolute(target.repoRoot)) return Promise.resolve<RatifyCliHandoff>({ outcome: "refused" });
      return handOff(seams, `improvement-action:${target.operationId}`, ["improvement-action", target.operationId, "--state-dir", target.stateDir, "--repo-root", target.repoRoot], `improvement-${target.operationId}`);
    } } : {}),
    ...(seams ? { productPlan(target: RatifyProductPlanTarget) {
      const refused = !/^[a-f0-9]{64}$/.test(target.operationId) || !isAbsolute(target.repoRoot) || (target.mode !== "create" && target.mode !== "clarify") ||
        target.brief.trim().length === 0 || Buffer.byteLength(target.brief) > RATIFY_PRODUCT_PLAN_BRIEF_BYTES;
      if (refused) return Promise.resolve<RatifyCliHandoff>({ outcome: "refused" });
      return handOff(seams, ratifyProductPlanTaskId(target.operationId), ["plan", `--mode=${target.mode}`, target.brief, "--repo-root", target.repoRoot], `product-plan-${target.operationId}`);
    } } : {}),
    approve(proposalId) {
      if (seams) return handOff(seams, proposalId, ["approve", proposalId], `approve-${proposalId}`).then(() => undefined);
      spawnDetached(["approve", proposalId], `approve-${proposalId}`);
      return undefined;
    },
    ...(seams ? { approveEach(proposalIds: readonly string[]) {
      if (proposalIds.length === 1) return handOff(seams, proposalIds, ["approve", proposalIds[0]!], `approve-${proposalIds[0]}`).then(() => undefined);
      return handOff(seams, proposalIds, ["approve", "--each", ...proposalIds], `approve-each-${proposalIds.length}`).then(() => undefined);
    } } : {}),
    reframe(proposalId, feedback, input) {
      const causalScope = seams?.causalScope;
      if (input && (causalScope === undefined || typeof causalScope.instance !== "string" || causalScope.instance.length === 0 || !verifiedInboxInput(input, causalScope, proposalId, feedback))) return Promise.resolve<RatifyCliHandoff>({ outcome: "unknown" });
      if (seams) {
        const handedOff = handOff(seams, proposalId, ["reframe", proposalId, "--feedback", feedback,
          ...(input ? ["--input-id", input.id, "--instance", seams.causalScope!.instance!] : [])], `reframe-${proposalId}`);
        return input ? handedOff : handedOff.then(() => undefined);
      }
      spawnDetached(["reframe", proposalId, "--feedback", feedback], `reframe-${proposalId}`);
      return undefined;
    },
    ...(seams ? { queueApproval: (proposalId: string) => queueApprovalJob(dirname(seams.ledgerPath), seams.ledgerPath, proposalId) } : {}),
    inFlight: (proposalId) => running.has(proposalId) || (seams !== undefined && approvalJobInFlight(dirname(seams.ledgerPath), proposalId)),
  };
}

interface ApproveProposalInput {
  proposalId: string;
}

function validateApproveProposal(body: unknown): { error: string } | ApproveProposalInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.proposalId !== "string" || !body.proposalId.trim()) return { error: "proposalId is required" };
  return { proposalId: body.proposalId };
}

/** Write-scoped approve: classify live to avoid poll/click races; 409 with {@link refusalReason}
 * unless ready. Hand off to {@link RatifyCliGateway.approve} and ledger
 * `panel.proposal_approve_requested` immediately. */
export function buildApproveProposalRoute(deps: PanelGraphDeps): Route {
  return buildInboxVerbRoute("approve", deps);
}

interface ReframeProposalInput {
  proposalId: string;
  feedback: string;
  idempotencyKey?: string;
}

function validateReframeProposal(body: unknown): { error: string } | ReframeProposalInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.proposalId !== "string" || !body.proposalId.trim()) return { error: "proposalId is required" };
  if (typeof body.feedback !== "string" || !body.feedback.trim()) return { error: "feedback is required" };
  const key = validateIdempotencyKey(body);
  if (typeof key === "object") return key;
  return { proposalId: body.proposalId, feedback: body.feedback, ...(key === undefined ? {} : { idempotencyKey: key }) };
}

/** Write-scoped reframe: verbatim operator feedback to {@link RatifyCliGateway.reframe}; ledger
 * `panel.proposal_reframe_requested`. */
export function buildReframeProposalRoute(deps: PanelGraphDeps): Route {
  return buildInboxVerbRoute("reframe", deps);
}

// ── POST /v1/inbox/archive, POST /v1/inbox/snooze — set an item aside without deciding it (W1-T8831) ──

interface ArchiveProposalInput {
  proposalId: string;
  archived: boolean;
}

function validateArchiveProposal(body: unknown): { error: string } | ArchiveProposalInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.proposalId !== "string" || !body.proposalId.trim()) return { error: "proposalId is required" };
  if (typeof body.archived !== "boolean") return { error: "archived must be a boolean" };
  return { proposalId: body.proposalId, archived: body.archived };
}

interface SnoozeProposalInput {
  proposalId: string;
  until: string | null;
}

/** `until` is an RFC 3339 UTC instant (`Z` suffix) or null, which wakes the item now. */
export { RFC3339_UTC };

function validateSnoozeProposal(body: unknown): { error: string } | SnoozeProposalInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.proposalId !== "string" || !body.proposalId.trim()) return { error: "proposalId is required" };
  if (body.until === null) return { proposalId: body.proposalId, until: null };
  if (typeof body.until !== "string" || !RFC3339_UTC.test(body.until) || !Number.isFinite(Date.parse(body.until))) return { error: "until must be an RFC 3339 UTC time (e.g. 2026-10-14T09:00:00Z) or null" };
  return { proposalId: body.proposalId, until: body.until };
}

/** Record the current observation as a reversible keep decision, or clear that decision. */
export function buildKeepProposalRoute(deps: PanelGraphDeps): Route {
  return buildInboxVerbRoute("keep", deps);
}

/** Write-scoped LOW archive: idempotently set/clear `archived`, never proposal state; actions still
 * work and un-archive it. Unknown active id: 404. Ledger `inbox.archived`; retain the mark in
 * `state/inbox-triage.json` across compaction. The next slow-lane pass renders it. */
export function buildArchiveProposalRoute(deps: PanelGraphDeps): Route {
  return buildInboxVerbRoute("archive", deps);
}

/** Write-scoped LOW snooze: future RFC 3339 UTC `until`, or null to wake. Unknown id: 404;
 * nonfuture time: 400. Idempotent; ledger `inbox.snoozed`. Only the slow-lane pass judges time
 * and re-emits pages when due ({@link nextInboxSnoozeWake}); the view holds no clock. */
export function buildSnoozeProposalRoute(deps: PanelGraphDeps): Route {
  return buildInboxVerbRoute("snooze", deps);
}

interface DeclineProposalInput {
  proposalId: string;
  reason: string;
  idempotencyKey?: string;
}

type ProposalVerdictActor = InboxVerbActor & { terminalVerdict?: boolean };

function validateDeclineProposal(body: unknown): { error: string } | DeclineProposalInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.proposalId !== "string" || !body.proposalId.trim()) return { error: "proposalId is required" };
  if (typeof body.reason !== "string" || !body.reason.trim()) return { error: "reason is required" };
  const key = validateIdempotencyKey(body);
  if (typeof key === "object") return key;
  return { proposalId: body.proposalId, reason: body.reason, ...(key === undefined ? {} : { idempotencyKey: key }) };
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{1,200}$/;
const IDEMPOTENCY_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function validateIdempotencyKey(body: Record<string, unknown>): string | undefined | { error: string } {
  if (body.idempotencyKey === undefined) return undefined;
  if (typeof body.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(body.idempotencyKey)) {
    return { error: "idempotencyKey must be 1..200 characters of A-Z a-z 0-9 : _ -" };
  }
  return body.idempotencyKey;
}

interface InboxDecisionKeyEntry {
  proposalId: string;
  decision: string;
  textDigest: string;
  status: number;
  body: unknown;
  at: number;
}

function inboxDecisionKeysPath(stateDir: string): string {
  return join(stateDir, "inbox-decision-keys.json");
}

function readInboxDecisionKeys(stateDir: string): Record<string, InboxDecisionKeyEntry> {
  try {
    const parsed = JSON.parse(readFileSync(inboxDecisionKeysPath(stateDir), "utf8")) as unknown;
    if (!isRecord(parsed)) return {};
    const out: Record<string, InboxDecisionKeyEntry> = {};
    for (const [key, raw] of Object.entries(parsed)) {
      if (!isRecord(raw)) continue;
      const { proposalId, decision, textDigest, status, body, at } = raw;
      if (typeof proposalId === "string" && typeof decision === "string" && typeof textDigest === "string"
        && typeof status === "number" && typeof at === "number") out[key] = { proposalId, decision, textDigest, status, body, at };
    }
    return out;
  } catch {
    // deliberate: a missing or torn store remembers no key.
    return {};
  }
}

/** A keyed repeat answers the first outcome with `duplicate: true`; a key reused for another decision is 409. */
function withDecisionKey(
  deps: PanelGraphDeps,
  key: string | undefined,
  identity: { proposalId: string; decision: string; text: string },
  respond: InboxVerbRespond,
  run: (respond: InboxVerbRespond) => void,
): void {
  if (key === undefined) {
    run(respond);
    return;
  }
  const stateDir = join(deps.inboxRoot, "state");
  const now = (deps.inboxClock ?? systemClock).now();
  const textDigest = createHash("sha256").update(identity.text).digest("hex");
  const held = readInboxDecisionKeys(stateDir);
  const prior = held[key];
  if (prior !== undefined && now - prior.at < IDEMPOTENCY_KEY_TTL_MS) {
    if (prior.proposalId !== identity.proposalId || prior.decision !== identity.decision || prior.textDigest !== textDigest) {
      respond(409, { error: "idempotency_key_reused", detail: "this idempotencyKey was already used for a different proposal, decision or text" });
      return;
    }
    respond(prior.status, { ...(isRecord(prior.body) ? prior.body : {}), duplicate: true });
    return;
  }
  run((status, body, headers) => {
    const fresh: Record<string, InboxDecisionKeyEntry> = {};
    for (const [id, entry] of Object.entries(held)) if (now - entry.at < IDEMPOTENCY_KEY_TTL_MS) fresh[id] = entry;
    fresh[key] = { proposalId: identity.proposalId, decision: identity.decision, textDigest, status, body, at: now };
    writeAtomic(inboxDecisionKeysPath(stateDir), JSON.stringify(fresh) + "\n");
    respond(status, body, headers);
  });
}

/** Both inbox verdict routes classify the proposal, then let {@link applyProposalVerdict} decide and record. */
function proposalVerdictResponse(
  kind: ProposalVerdictKind,
  deps: PanelGraphDeps,
  input: DeclineProposalInput,
  actor: ProposalVerdictActor,
  respond: InboxVerbRespond,
): void {
  const { proposals, classifications } = classifyInboxDecision(deps, input.proposalId, !actor.terminalVerdict);
  if (refuseInformationalProposal(proposals, classifications, input.proposalId, respond)) return;
  const found = {
    exists: proposals.some((p) => p.id === input.proposalId),
    classification: classifications.find((c) => c.proposalId === input.proposalId),
  };
  const origin = actor.origin;
  const outcome = applyProposalVerdict(kind, input, found, (step, id, reason) => {
    // W1-T10077: a decline of a verify-human proposal records the state it was given on, so a material change can re-open it.
    const observedState = step === "panel.proposal_declined" ? observedStateOfProposalSummary(proposals.find((p) => p.id === id)?.summary ?? "") : undefined;
    const row = appendPanelLedger(deps.ledgerPath, step, id, origin, { reason, ...(observedState ? { observed_state: observedState } : {}) });
    // W1-T9252: the operator's action also lands on the item's thread; a store fault never fails the verb.
    recordRowThreadEvents({ ...row, task_id: id, origin, reason }, [{ id }], { threadStorePath: inboxThreadStorePath(deps.inboxRoot) }, deps.logProjection);
  });
  if (!outcome.ok) {
    respond(outcome.status, { error: outcome.error, detail: outcome.detail });
    return;
  }
  if (!actor.terminalVerdict) clearInboxArchive(join(deps.inboxRoot, "state"), input.proposalId);
  respond(200, { ok: true, proposalId: input.proposalId, ...(kind === "decline" ? { declined: true } : { restored: true }) });
}

/** Write-scoped decline (W1-T2604): an explicit operator decision. Restore reverses it, latest wins
 * (W1-T3407). History: docs/forensics/panel-graph.md. */
export function buildDeclineProposalRoute(deps: PanelGraphDeps): Route {
  return buildInboxVerbRoute("decline", deps);
}

/** POST /v1/inbox/restore — W1-T3407, the reversal decline never had. Symmetric with it: same
 *  scope, LOW tier, 404. Refuses only a RATIFIED proposal (its task is already filed) and 409s one
 *  that is not declined. FALSIFIER: test/a-decline-can-be-taken-back.test.ts. */
export function buildRestoreProposalRoute(deps: PanelGraphDeps): Route {
  return buildInboxVerbRoute("restore", deps);
}

// Daily-cost-ceiling set/clear (W1-T364): operator writes take effect next tick (W1-T363), no restart.
// Use `deps.root`, never `inboxRoot`; the store owns bounds checks, PolicyError maps to 400.
// Operator-ruling/pre-W1-T363 history: docs/forensics/panel-graph.md.

interface SetDailyCostCeilingInput {
  usd: number;
}

function validateSetDailyCostCeiling(body: unknown): { error: string } | SetDailyCostCeilingInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.usd !== "number") return { error: "usd must be a number" };
  return { usd: body.usd };
}

/** Shared set/clear who/from/to/effective audit (W1-T333). `fromUsd` is the prior effective value,
 * never raw override content, preserving an accurate "from" even after malformed-file fallback. */
function ledgerCeilingAudit(deps: Pick<PanelGraphDeps, "ledgerPath">, req: IncomingMessage, fromUsd: number, toUsd: number, effectiveUsd: number): void {
  appendDailyCostCeilingOverrideAudit(deps.ledgerPath, {
    runId: `CEILING-${Date.now()}`,
    taskId: "_console",
    who: bearerTokenId(req),
    fromUsd,
    toUsd,
    effectiveUsd,
  });
}

/** Shared by both handlers below so the `deps.policy ??` seam (test/config-reader-seams.test.ts's
 *  structural lock) appears exactly ONCE in this file's source, never duplicated per route. */
function ceilingPolicy(deps: Pick<PanelGraphDeps, "policy">): Policy {
  return deps.policy ?? loadDefaultPolicy();
}

/** Write-scoped ceiling `{usd}`: the store validates bounds. Return the resolved effective
 * ceiling, never echo raw input as though an unhonored write took hold. */
export function buildSetDailyCostCeilingRoute(deps: PanelGraphDeps): Route {
  return {
    method: "POST",
    path: "/v1/policy/daily-cost-ceiling",
    scope: "write",
    // W1-T404: MIDDLE — reversible (lowered again / cleared) but a spend force multiplier:
    // raising it spends nothing, it removes the thing that would have stopped the spending.
    tier: "middle",
    handler: jsonAction(validateSetDailyCostCeiling, (input, req, res) => {
      const policy = ceilingPolicy(deps);
      const before = resolveDailyCostCeiling(deps.root, policy);
      try {
        writeDailyCostCeilingOverride(deps.root, input.usd, policy);
      } catch (err) {
        if (err instanceof PolicyError) {
          sendJson(res, 400, { error: "invalid_request", detail: err.message });
          return;
        }
        throw err;
      }
      const after = resolveDailyCostCeiling(deps.root, policy);
      ledgerCeilingAudit(deps, req, before.usd, input.usd, after.usd);
      sendJson(res, 200, { ok: true, usd: after.usd, provenance: after.provenance, committedDefaultUsd: after.committedDefaultUsd });
    }),
  };
}

/** Write-scoped, bodyless clear via `clearDailyCostCeilingOverride`: idempotently remove
 * `state/DAILY_COST_CEILING_OVERRIDE`, reverting to the committed `plan/policy.yaml` default. */
export function buildClearDailyCostCeilingRoute(deps: PanelGraphDeps): Route {
  return {
    method: "POST",
    path: "/v1/policy/daily-cost-ceiling/clear",
    scope: "write",
    // W1-T404: MIDDLE — reversible (re-set again) but a spend force multiplier, same reasoning
    // as the set route above.
    tier: "middle",
    handler: async (req, res) => {
      const policy = ceilingPolicy(deps);
      const before = resolveDailyCostCeiling(deps.root, policy);
      clearDailyCostCeilingOverride(deps.root);
      const after = resolveDailyCostCeiling(deps.root, policy);
      ledgerCeilingAudit(deps, req, before.usd, after.committedDefaultUsd, after.usd);
      sendJson(res, 200, { ok: true, usd: after.usd, provenance: after.provenance, committedDefaultUsd: after.committedDefaultUsd });
    },
  };
}

/** Routes that can only read the process-owned plan snapshot. No write route accepts that capability. */
export function buildPanelReadRoutes(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route[] {
  return [
    buildActionResultsRoute(deps.ledgerPath),
    buildOperatorActivityRoute(deps, readPlanSnapshot),
    buildFeedbackInboxRoute(deps, readPlanSnapshot),
    buildTraceRoute(deps, readPlanSnapshot),
    buildDrainPreviewRoute(deps, readPlanSnapshot),
    buildPlanViewRoute(deps, readPlanSnapshot),
    buildInboxRoute(deps, readPlanSnapshot),
    buildInboxThreadsRoute(deps, readPlanSnapshot),
    buildInboxAttentionCensusRoute(deps, readPlanSnapshot),
    buildInboxThreadRoute(deps, readPlanSnapshot),
  ];
}

/**
 * W1-T13651: Approve cannot read a torn working tree (W1-T2220(c)). A git read plus parsing all shards once held
 * serve's request loop for 25 seconds (2026-11-18). Reuse the board's committed-ref snapshot when available;
 * otherwise read the plan at HEAD through git.
 */
export function approvePlanReader(deps: Pick<PanelGraphDeps, "root" | "readPlanSnapshot" | "readPlanSource">): (planPath: string) => Plan {
  const source = deps.readPlanSource?.();
  const held = deps.readPlanSnapshot;
  if (held && source?.state === "loaded" && source.identity.startsWith("ref:")) return () => held();
  return (planPath) => loadPlanAtRef(deps.root, relative(deps.root, planPath));
}

/** A readable age observation is not a decision or execution request, including through old options. */
function refuseInformationalProposal(proposals: Proposal[], classifications: InboxClassification[], proposalId: string, respond: InboxVerbRespond): boolean {
  const matches = proposals.filter(proposal => proposal.id === proposalId);
  const classified = classifications.filter(item => item.proposalId === proposalId);
  if (matches.length !== 1 || classified.length !== 1) return false;
  const retirement = classified[0]!.retirement;
  const requiresReview = retirement !== undefined && retirement.state === "restored_for_review";
  const informational = isAgeOnlyInboxInformation({ ...matches[0]!, requiresReview });
  if (informational !== true) return false;
  respond(409, { error: "informational_only", detail: "This age observation is readable information, not an operator decision or work request." });
  return true;
}

/** W1-T13235: archive and snooze only need to know the proposal exists: read the registry prepareInboxPass reads, nothing more. */
function inboxRegistryHas(deps: PanelGraphDeps, proposalId: string): boolean {
  return parseProposalRegistry(readFileIfExists(inboxInputPaths(deps).registryPath)).some((p) => p.id === proposalId);
}

/** Give approve the same named-task plan as the Inbox. */
async function askCatalogDeps(deps: PanelGraphDeps, publicPlan: Plan, proposal: Proposal): Promise<PanelGraphDeps> {
  if (deps.inboxReferentPlan || missingAskTasks(publicPlan, [proposal]).size === 0) return deps;
  const read = deps.readInboxCatalog ?? ((pub: () => Plan | undefined) => readBoardCatalogs(pub, dirname(deps.ledgerPath)));
  const context = await read(() => publicPlan);
  const combined = context?.outcome === "ok" ? context.plan : undefined;
  return combined ? { ...deps, inboxReferentPlan: () => combined } : deps;
}

export function buildInboxVerbActions(deps: PanelGraphDeps, causalScope?: InboxCausalScope): InboxVerbActions {
  const verdict = (kind: ProposalVerdictKind) =>
    validatedInboxAction(validateDeclineProposal, (input, actor, respond) =>
      withSkillDraftVerdictLock(dirname(deps.ledgerPath), input.proposalId, () =>
        withDecisionKey(deps, input.idempotencyKey, { proposalId: input.proposalId, decision: kind, text: input.reason }, respond,
          (answer) => proposalVerdictResponse(kind, deps, input, actor, answer))));
  const improvementReviewRequired = (proposalId: string, respond: InboxVerbRespond): boolean => {
    if (!proposalId.startsWith("improvement:")) return false;
    respond(409, { error: "improvement_review_required", detail: "Use this improvement's saved conversation to change its goal, request a draft, or review and file its exact draft." });
    return true;
  };
  return {
    approve: validatedInboxAction(validateApproveProposal, async (input, actor, respond) => {
      if (improvementReviewRequired(input.proposalId, respond)) return;
      // W1-T14977: a machine-judge ask is approvable as its task's release too, so an archived release refuses both.
      const taskId = /^(?:verify-human|machine-judge):([A-Za-z0-9-]+)$/.exec(input.proposalId)?.[1];
      const retained = taskId ? await readRetainedHumanReleases(deps) : undefined;
      const receipt = taskId ? retained?.receipts.get(taskId) : undefined;
      if (receipt) {
        respond(409, { error: "not_ready", detail: `${input.proposalId} was already released; ${receipt}` });
        return;
      }
      // The one call site among classifyAllProposals's consumers that hands off to an
      // irreversible spawn, so it alone reads via loadPlanAtRef, "cannot be partial" (W1-T2220).
      // W1-T13605: like every other write, it classifies only the proposal it names. The full pass ran every
      // anchor's git grep on serve's main thread after a cold start: a 123 s loop stall on 2026-11-18.
      const plan = approvePlanReader(deps)(deps.planPath);
      const readProposals = inboxProposalReader(deps);
      const proposal = readProposals().find(p => p.id === input.proposalId);
      const classifiedDeps = proposal ? await askCatalogDeps(deps, plan, proposal) : deps;
      const { proposals, classifications } = classifyAllProposals(classifiedDeps, () => plan, input.proposalId);
      if (!proposals.some((p) => p.id === input.proposalId)) {
        respond(404, { error: "not_found", detail: `no active proposal "${input.proposalId}"` });
        return;
      }
      const classification = classifications.find((c) => c.proposalId === input.proposalId);
      if (refuseInformationalProposal(proposals, classifications, input.proposalId, respond)) return;
      const classifiedProposal = proposals.find(p => p.id === input.proposalId)!;
      if (!classification || (classification.state !== "ready" && !needsDraftBeforeApprove(classifiedProposal, classification))) {
        respond(409, {
          error: "not_ready",
          detail: classification ? refusalReason(classification) : `${input.proposalId}: classification unavailable`,
        });
        return;
      }
      const origin = actor.origin;
      clearInboxArchive(join(deps.inboxRoot, "state"), input.proposalId);
      appendPanelLedger(deps.ledgerPath, "panel.proposal_approve_requested", input.proposalId, origin, {});
      if (deps.ratify.queueApproval) deps.ratify.queueApproval(input.proposalId);
      else deps.ratify.approve(input.proposalId);
      respond(200, { ok: true, proposalId: input.proposalId, started: true });
    }),
    reframe: validatedInboxAction(validateReframeProposal, (input, actor, respond) =>
      withDecisionKey(deps, input.idempotencyKey, { proposalId: input.proposalId, decision: "reframe", text: input.feedback }, respond, (answer) => {
        if (improvementReviewRequired(input.proposalId, answer)) return;
        const { proposals, classifications } = classifyInboxDecision(deps, input.proposalId);
        if (!proposals.some((p) => p.id === input.proposalId)) {
          answer(404, { error: "not_found", detail: `no active proposal "${input.proposalId}"` });
          return;
        }
        const origin = actor.origin;
        if (refuseInformationalProposal(proposals, classifications, input.proposalId, answer)) return;
        clearInboxArchive(join(deps.inboxRoot, "state"), input.proposalId);
        appendPanelLedger(deps.ledgerPath, "panel.proposal_reframe_requested", input.proposalId, origin, { feedback: input.feedback });
        deps.ratify.reframe(input.proposalId, input.feedback);
        answer(200, { ok: true, proposalId: input.proposalId, started: true });
      })),
    keep: validatedInboxAction<{ proposalId: string; kept: boolean; reason?: string }>((body: unknown) => {
      const id = validateApproveProposal(body);
      if ("error" in id) return id;
      const fields = body as Record<string, unknown>;
      if (fields.kept !== undefined && typeof fields.kept !== "boolean") return { error: "kept must be a boolean" };
      if (fields.reason !== undefined && typeof fields.reason !== "string") return { error: "reason must be a string" };
      return { ...id, kept: fields.kept !== false, reason: fields.reason as string | undefined };
    }, async (input, actor, respond) => {
      // A fresh Inbox pass already classified this proposal against the same public plan and
      // named ops tasks. Reuse it when available; cold writes still classify through the
      // task-aware path below.
      let classified = freshInboxDecision(deps, input.proposalId);
      if (!classified) {
        const plan = (deps.readPlanSnapshot ?? loadPlan)(deps.planPath);
        const readProposals = inboxProposalReader(deps);
        const proposalForPlan = readProposals().find(p => p.id === input.proposalId);
        const classifiedDeps = proposalForPlan ? await askCatalogDeps(deps, plan, proposalForPlan) : deps;
        classified = classifyAllProposals(classifiedDeps, () => plan, input.proposalId);
      }
      const proposal = classified.proposals.find(p => p.id === input.proposalId);
      if (!proposal) { respond(404, { error: "not_found", detail: `no active proposal "${input.proposalId}"` }); return; }
      const classification = classified.classifications.find(c => c.proposalId === input.proposalId);
      if (refuseInformationalProposal(classified.proposals, classified.classifications, input.proposalId, respond)) return;
      if (!classification || classification.state === "ratified" || classification.state === "declined" || classification.state === "retired") {
        respond(409, { error: "not_decidable", detail: "The proposal is no longer awaiting a decision." }); return;
      }
      const stateDir = join(deps.inboxRoot, "state");
      const held = readTriage(stateDir);
      const { keptAt, keptState: prior, keptChanged, ...rest } = held[input.proposalId] ?? {};
      const observed = inboxKeptState(proposal, classification, plainInboxMessage(proposal, readPlainStore(plainStorePath(stateDir))));
      const at = keptAt && prior && !keptChanged && !keptStateChange(prior, observed) ? keptAt : (deps.inboxClock ?? systemClock).iso();
      const entry = input.kept ? { keptAt: at, keptState: observed } : rest;
      putTriage(stateDir, held, input.proposalId, entry);
      appendPanelLedger(deps.ledgerPath, "inbox.kept", input.proposalId, actor.origin, { kept: input.kept, keptState: observed, ...(input.reason === undefined ? {} : { reason: input.reason }) });
      respond(200, { ok: true, proposalId: input.proposalId, kept: input.kept, ...(input.kept ? { keptAt: at } : {}) });
    }),
    archive: validatedInboxAction(validateArchiveProposal, (input, actor, respond) => {
      if (!inboxRegistryHas(deps, input.proposalId)) {
        respond(404, { error: "not_found", detail: `no active proposal "${input.proposalId}"` });
        return;
      }
      const clock = deps.inboxClock ?? systemClock;
      const held = setInboxArchived(join(deps.inboxRoot, "state"), input.proposalId, input.archived, clock.iso());
      appendPanelLedger(deps.ledgerPath, "inbox.archived", input.proposalId, actor.origin, { archived: input.archived });
      respond(200, { ok: true, proposalId: input.proposalId, archived: input.archived, ...(held?.archivedAt === undefined ? {} : { archivedAt: held.archivedAt }) });
    }),
    snooze: validatedInboxAction(validateSnoozeProposal, (input, actor, respond) => {
      if (!inboxRegistryHas(deps, input.proposalId)) {
        respond(404, { error: "not_found", detail: `no active proposal "${input.proposalId}"` });
        return;
      }
      const clock = deps.inboxClock ?? systemClock;
      if (input.until !== null && Date.parse(input.until) <= clock.now()) {
        respond(400, { error: "invalid_request", detail: expiredSnoozeDetail(clock.iso()) });
        return;
      }
      const held = setInboxSnoozed(join(deps.inboxRoot, "state"), input.proposalId, input.until);
      appendPanelLedger(deps.ledgerPath, "inbox.snoozed", input.proposalId, actor.origin, { until: input.until });
      respond(200, { ok: true, proposalId: input.proposalId, snoozedUntil: held?.snoozedUntil ?? null });
    }),
    decline: verdict("decline"),
    restore: verdict("restore"),
    reply: validatedInboxAction(validateThreadReply, async (input, caller, respond) => {
      const proposalId = proposalIdOfThread(input.threadId)!;
      // The detail route and daemon responder both require a current operator-owned item.
      // A syntactically valid but orphaned id must not receive a success receipt for a
      // message the responder will silently have no item to answer.
      const classified = await inboxRead(deps);
      if (!classified) return void respond(503, { error: "inbox_not_ready", detail: "serve's slow lane has not persisted an inbox classification yet" }, { "retry-after": "5" });
      const operator = caller.operator;
      const actor = caller.origin;
      const replyId = createHash("sha256").update(`${actor}\0${input.threadId}\0${input.intentId ?? randomUUID()}`).digest("hex");
      const proposal = classified.proposals.find(p => p.id === proposalId);
      if (proposal && isAgeOnlyInboxInformation(proposal)) {
        const thread = readThread(input.threadId, { threadStorePath: inboxThreadStorePath(deps.inboxRoot) });
        if (thread.status !== "ok") return void respond(503, { error: "thread_store_unreadable", detail: "The current question cannot be verified." });
        const existingIntent = thread.messages.some(message => message.role === "reply" && message.extra?.replyId === replyId);
        if (!existingIntent && !hasUnansweredInboxQuestion(thread.messages) && refuseInformationalProposal(classified.proposals, classified.classifications, proposalId, respond)) return;
      }
      if (!operatorThreadItems(deps, undefined, classified).some((item) => item.proposalId === proposalId && item.state !== "retired")) {
        respond(404, { error: "not_found", detail: "operator inbox thread is unavailable" });
        return;
      }
      const repository = causalScope?.repository ?? deps.inboxSourceIdentity?.repository ?? deps.inboxAuditScope?.repository;
      const inputReference = repository ? captureInboxInput({ repository }, proposalId, input.text, replyId) : undefined;
      const store = { threadStorePath: inboxThreadStorePath(deps.inboxRoot) };
      const lockId = createHash("sha256").update(input.threadId).digest("hex");
      try {
        withInflightLock(join(dirname(store.threadStorePath), "reply-locks"), lockId, () => {
          let stored: { kind: "appended" | "existing" | "conflict"; seq: number; ts?: number };
          try {
            stored = (deps.appendInboxReplyMessage ?? appendThreadReplyOnce)(inboxThreadIdentity(proposalId), input.text, replyId, store,
              { ...(operator ? { operator } : {}), ...(inputReference ? { input: inputReference } : {}) });
          } catch {
            const check = readThread(input.threadId, store);
            const prior = check.status === "ok" ? check.messages.find((message) => message.role === "reply" && message.extra?.replyId === replyId) : undefined;
            if (!prior) {
              respond(503, { error: "reply_store_unavailable", delivery: check.status === "ok" ? "not_delivered" : "unverified", replyId });
              return;
            }
            stored = { kind: prior.body === input.text ? "existing" : "conflict", seq: prior.seq, ts: prior.ts };
          }
          if (stored.kind === "conflict") {
            respond(409, { error: "reply_intent_conflict", delivery: "not_delivered", priorReplyId: replyId });
            return;
          }
          clearInboxKeep(join(deps.inboxRoot, "state"), proposalId);
          const priorAudit = stored.kind === "existing" ? inboxReplyAuditState(deps.ledgerPath, replyId, stored.ts) : "absent";
          if (priorAudit === "unverified") {
            respond(200, { ok: true, delivery: "delivered", audit: "unverified", replyId, threadId: input.threadId, waitingOn: "daemon", duplicate: true });
            return;
          }
          if (priorAudit === "absent") {
            try {
              (deps.appendInboxReplyAudit ?? appendPanelLedger)(deps.ledgerPath, "inbox.thread_replied", proposalId, actor, {
                thread_id: input.threadId, reply_id: replyId, message_seq: stored.seq, ...(inputReference ? { input: inputReference } : {}),
              });
            } catch {
              respond(200, { ok: true, delivery: "delivered", audit: "gap", replyId, threadId: input.threadId, waitingOn: "daemon", duplicate: stored.kind === "existing" });
              return;
            }
          }
          respond(200, { ok: true, delivery: "delivered", audit: "recorded", replyId, threadId: input.threadId, waitingOn: "daemon", duplicate: stored.kind === "existing" });
        }, { run_id: replyId });
      } catch (error) {
        if (!(error instanceof InflightLockError)) throw error;
        respond(409, { error: "reply_in_progress", delivery: "unverified", replyId });
      }
    }),
  };
}

function buildInboxVerbRoute(name: InboxVerbName, deps: PanelGraphDeps): Route {
  const spec = INBOX_VERBS.find(verb => verb.name === name)!;
  const actions = buildInboxVerbActions(deps);
  return { method: "POST", path: spec.path, scope: "write", tier: spec.tier,
    handler: (req, res, ctx) => {
      const scopedActions = ctx.params?.inboxThreadRepository === undefined ? actions : buildInboxVerbActions(deps, {
        repository: ctx.params.inboxThreadRepository, instance: ctx.params.inboxThreadInstance,
      });
      return jsonAction(body => ({ body }), ({ body }, request, response) => {
        // Terminal verdicts use the recorded decline and preserve the existing triage marks.
        const actor: ProposalVerdictActor = { origin: bearerTokenId(request), operator: operatorName(request),
          terminalVerdict: request.headers[INBOX_TERMINAL_VERDICT_HEADER] === "1" };
        return spec.perform(scopedActions, body, actor,
          (status, result, headers) => {
            for (const [key, value] of Object.entries(headers ?? {})) response.setHeader(key, value);
            sendJson(response, status, result);
          });
      })(req, res);
    },
  };
}

/** Write factories take only durable dependencies, so a process read snapshot cannot reach a mutation. */
export function buildPanelWriteRoutes(deps: PanelGraphDeps): Route[] {
  return [
    buildSubmitFeedbackRoute(deps),
    buildPreviewFeedbackRoute(deps),
    buildProposalDecisionRoute(deps),
    ...INBOX_VERBS.map(verb => buildInboxVerbRoute(verb.name, deps)),
    buildInboxThreadReadRoute(deps),
    buildSetDailyCostCeilingRoute(deps),
    buildClearDailyCostCeilingRoute(deps),
  ];
}

/** Every panel graph route, for a caller registering the full set at once (`rmd serve` wiring). */
export function buildPanelGraphRoutes(deps: PanelGraphDeps, readPlanSnapshot?: () => Plan): Route[] {
  const bound = readPlanSnapshot && deps.readPlanSnapshot !== readPlanSnapshot ? { ...deps, readPlanSnapshot } : deps;
  return [...buildPanelReadRoutes(bound, readPlanSnapshot), ...buildPanelWriteRoutes(bound)];
}
