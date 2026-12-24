import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { operatorReleaseContractChanged, qualifyReleaseEvidence, releaseContractPins, type ReleaseEvidence } from "./operator-release.js";
/** Bounded, deterministic DAG dispatch through run-task (WS-1). Dependencies use
 *  {@link unmetDependencies}, status is GitHub-derived, and headroom uses headroom.ts (W1-T4).
 *  INVARIANT: stop on halting verdicts so dependents cannot build on missing work. Both loops use
 *  {@link haltsDrain} and the six {@link NON_HALTING_VERDICTS}; daemon skip-and-continue is W1-T46. */
// Why: the stop-on-block rule and the argument behind it (W1-T46) — docs/forensics/drain.md.

import { runEndedBy } from "./run-child-contract.js";
import type { RunResult } from "./run-result.js";
import { systemClock } from "./clock.js";
import { headroomExhausted, UNREADABLE_DEGRADED_LIMIT } from "./headroom.js";
import type { UsageSnapshot } from "./headroom.js";
import { expeditePastWipInFlight, EXPEDITE_PAST_WIP, EXPEDITE_PAST_WIP_SETTLED, queueGovernorDeferralFields, type CostGovernorResult, type MemoryGovernorResult, type QueueGovernorResult } from "./sweep.js";
import { checkDispatchGovernors, checkNewBuildReservation, consultMemoryReads, governorDeferPayload, newBuildReservationPayload, type DispatchGovernorDeps, type DispatchGovernorVerdict, type MemoryReadHold, type MemoryReadTracker, type NewBuildReservationVerdict } from "./dispatch-governor.js";
import { loadPlanQuarantiningDuplicates, reloadPlanKeepingUnseenDependencies, unmetDependencies, unmetTaskPrecondition, type KeepsUnseenDependency, type Plan, type Task, type TaskPreconditionOptions, type UnmetTaskPrecondition } from "./plan.js";
import { createPlanRevisionStore, type PlanRevisionStore } from "./plan-revision-store.js";
import {
  NO_OBSERVED_SCOPE,
  partitionByFileOverlap,
  serializedLedgerPayload,
  settledSetPayload,
  type ObservedScopeByTask,
} from "./dispatch-overlap.js";
import { taskIdFromRunBranch } from "./status.js";
import { isRecordTask, taskRulingPin, workflowPaths } from "./task-linter.js";
export { workflowPaths };
import type { OpenSiblingBuild, StatusProjection } from "./status.js";
import { measuredDispatchValue, redealFanoutOver, stridePassInputs, type DispatchValueContext } from "./dispatch-value.js";
import type { computeFlowAllocation, FlowAllocationMode } from "./flow-allocation.js";
import { createOpenPrBuildBackoffLogger, openPrBuildBackoff, type OpenPrBuildBackoffPolicy, type OpenPrBuildBackoffReading } from "./open-pr-build-backoff.js";

/** A merged predicate — DERIVED FROM GITHUB in the real runner (status.ts). */
export type MergedSet = (taskId: string) => boolean;

/** W1-T2675: credit from status.ts's `findMergedByHeadBranch` union. Report head-ref-only
 *  credit too: a merged PR can carry zero trailers (#1657). */
export type CreditPath = "trailer" | "head-ref" | "both";

/** Matched credit path and PR behind an `"already-merged"` refusal. */
export interface AlreadyMergedCredit {
  path: CreditPath;
  prNumber: number;
}

/** Label an existing refusal from `isMerged`'s own projection; `merged` remains the gate. */
export function alreadyMergedCreditFromProjection(
  projection: Partial<Pick<StatusProjection, "merged" | "source" | "prNumber">> | undefined,
): AlreadyMergedCredit | undefined {
  if (projection === undefined) return undefined;
  if (projection.merged !== true || typeof projection.prNumber !== "number") return undefined;
  if (projection.source === "trailer") return { path: "trailer", prNumber: projection.prNumber };
  if (projection.source === "head-branch") return { path: "head-ref", prNumber: projection.prNumber };
  return undefined;
}

/** Most-recent PR's number only while OPEN, from status.ts's `deriveStatus`, never a second read.
 *  Backs in-flight dedup (W1-T80, #143/#145 duplicate-build race). */
export type OpenPrCheck = (taskId: string) => number | undefined;

/** W1-T534: parse run-task ids via status.ts's tested `taskIdFromRunBranch`.
 *  INVARIANT: one `git ls-remote --heads origin 'run-*'` sweep per pass, never per candidate.
 *  Accept sha-tab-ref, bare ref or branch; malformed lines mean "not observed". */
// Why: the ref-sweep cost measurement and the anchoring argument (W1-T534) — docs/forensics/drain.md.
export function runBranchTaskIds(lsRemoteOutput: string): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const rawLine of lsRemoteOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const ref = line.includes("\t") ? line.split("\t")[1] : line;
    const branch = ref.replace(/^refs\/heads\//, "");
    const id = taskIdFromRunBranch(branch);
    if (id !== undefined) ids.add(id);
  }
  return ids;
}

/** W1-T4002: exact ref/sha from {@link runBranchTaskIds}'s same sweep. Task-id membership alone
 *  cannot distinguish an implementation from a plan-only filing. A bare ref has no sha and
 *  cannot release the guard through {@link planOnlyRunBranchReceipt}. */
export interface PushedRunRef {
  taskId: string;
  ref: string;
  sha?: string;
}

/** Parse recognizable run refs; reuse {@link runBranchTaskIds}'s string, never read twice per pass. */
export function parsePushedRunRefs(lsRemoteOutput: string): readonly PushedRunRef[] {
  const refs: PushedRunRef[] = [];
  for (const rawLine of lsRemoteOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const hasTab = line.includes("\t");
    const sha = hasTab ? line.split("\t")[0] : undefined;
    const rawRef = hasTab ? line.split("\t")[1] : line;
    const branch = rawRef.replace(/^refs\/heads\//, "");
    const taskId = taskIdFromRunBranch(branch);
    if (taskId !== undefined) refs.push({ taskId, ref: branch, sha });
  }
  return refs;
}

/** W1-T4002: exact ref/sha positively classified as plan-only by the same sweep pass
 *  (`OpenPrView.isPlanFiling === true`; sweep.ts's {@link planOnlyRunBranchReceipts}).
 *  Never infer classification here. A changed remote tip immediately loses the exception. */
export interface PlanOnlyRunBranchReceipt {
  ref: string;
  sha: string;
  prNumber: number;
}

/** Match both ref and sha: absent or changed sha never matches. The falsifier toggles this receipt. */
export function planOnlyRunBranchReceipt(ref: PushedRunRef, receipts: readonly PlanOnlyRunBranchReceipt[]): boolean {
  if (ref.sha === undefined) return false;
  return receipts.some((r) => r.ref === ref.ref && r.sha === ref.sha);
}

/** W1-T4002: block if any ref (caller-filtered to this task) lacks a receipt or orphan release.
 *  Empty refs never block. Falsifier: a second unmatched run-W1-T999-* ref keeps blocking even
 *  when the first matches; an exception releases an exact tip, never a whole task id. */
export function unmatchedRunRefsRemainBlocking(
  refs: readonly PushedRunRef[],
  receipts: readonly PlanOnlyRunBranchReceipt[],
  orphan?: OrphanRunBranchEvidence,
): boolean {
  if (refs.length === 0) return false;
  return refs.some((ref) => !planOnlyRunBranchReceipt(ref, receipts) && !orphanRunBranchReleased(ref, orphan));
}

/** Orphan release evidence, read once per pass: the reaper's proven no-PR ref/sha cache,
 *  this pass's clock, and live in-flight task locks. */
export interface OrphanRunBranchEvidence {
  noPrHeadShas: Readonly<Record<string, string>>;
  nowMs: number;
  liveTaskIds: ReadonlySet<string>;
  endedRunIds?: ReadonlySet<string>;
  longestSettledRunMs?: number;
  /** Test-only age override; production uses the observed settled span. */
  graceMs?: number;
  /** W1-T9482: when the sweep last requeued a task (`sweep.strike_ladder.requeued`), epoch ms; absent when
   *  it never did. A requeue is the sweep's order to rebuild, so a ref pushed before it is spent. Lazy so a
   *  caller reads its ledger only for a task that actually has a proven no-PR ref. */
  requeuedAtMs?: (taskId: string) => number | undefined;
}

/** Release a proven no-PR tip only without a live lock and with evidence the run is over.
 *  The ref and its commits remain on origin; a changed tip loses the no-PR proof. */
export function orphanRunBranchReleased(ref: PushedRunRef, orphan: OrphanRunBranchEvidence | undefined): boolean {
  return orphanRunBranchReleaseReason(ref, orphan) !== undefined;
}

function orphanRunBranchReleaseReason(ref: PushedRunRef, orphan: OrphanRunBranchEvidence | undefined):
  "run-ended-no-pr" | "older-than-observed-runs" | "orphan-run-branch-no-pr" | "requeue-released" | undefined {
  if (orphan === undefined || ref.sha === undefined) return undefined;
  if (orphan.noPrHeadShas[ref.ref] !== ref.sha || orphan.liveTaskIds.has(ref.taskId)) return undefined;
  const epoch = /-(\d{13})$/.exec(ref.ref);
  if (!epoch) return undefined;
  if (orphan.endedRunIds?.has(ref.ref.slice("run-".length))) return "run-ended-no-pr";
  const ageMs = orphan.nowMs - Number(epoch[1]);
  if (orphan.graceMs !== undefined) {
    if (Number.isFinite(orphan.graceMs) && orphan.graceMs >= 0 && ageMs >= orphan.graceMs) return "orphan-run-branch-no-pr";
  } else if (orphan.longestSettledRunMs !== undefined && Number.isFinite(orphan.longestSettledRunMs) &&
    orphan.longestSettledRunMs >= 0 && ageMs > orphan.longestSettledRunMs) return "older-than-observed-runs";
  if (requeueReleasesRef(ref, Number(epoch[1]), orphan)) return "requeue-released";
  return undefined;
}

/** W1-T9482: true when the sweep requeued `ref`'s task at or after the instant the ref was pushed. Only
 *  reached past the sha proof, so the ref has no pull request; a ref pushed AFTER the requeue (epoch later)
 *  is a build in flight and keeps blocking. */
function requeueReleasesRef(ref: PushedRunRef, epochMs: number, orphan: OrphanRunBranchEvidence): boolean {
  const requeuedAt = orphan.requeuedAtMs?.(ref.taskId);
  return requeuedAt !== undefined && Number.isFinite(requeuedAt) && epochMs <= requeuedAt;
}

/** W1-T4002: shared `hasPushedRunBranch` decision for {@link runDrain}, {@link runDrainLanes}
 *  and daemon selection. Block unless every observed ref is closed-unmerged (W1-T1207) or released
 *  by an exact receipt/orphan proof, so daemon and bounded drain cannot disagree. */
export function stillBlockedByPushedRunBranch(
  taskId: string,
  pushedRunBranches: ReadonlySet<string> | undefined,
  closedUnmergedRunBranches: ReadonlySet<string> | undefined,
  pushedRunRefs: readonly PushedRunRef[],
  planOnlyReceipts: readonly PlanOnlyRunBranchReceipt[],
  orphan?: OrphanRunBranchEvidence,
): boolean {
  if (pushedRunBranches === undefined || !pushedRunBranches.has(taskId)) return false;
  // A closed older PR says nothing about a newly pushed sibling of the same task.
  const refsForTask = pushedRunRefs.filter((r) => r.taskId === taskId &&
    (closedUnmergedRunBranches === undefined || !closedUnmergedRunBranches.has(r.ref)));
  return unmatchedRunRefsRemainBlocking(refsForTask, planOnlyReceipts, orphan);
}

/** W1-T4002: ledger each released collision using daemon's `plan-filing-run-branch-exception`
 *  reason, distinguishing proven release from an absent read. Call only when pushed refs exist
 *  and {@link stillBlockedByPushedRunBranch} returned false. */
export function logPlanOnlyRunBranchException(
  log: (step: string, extra?: Record<string, unknown>) => void,
  taskId: string,
  refs: readonly PushedRunRef[],
  receipts: readonly PlanOnlyRunBranchReceipt[],
  orphan?: OrphanRunBranchEvidence,
  reportedRefs: Set<string> = new Set(),
): void {
  for (const ref of refs) {
    const match = receipts.find((r) => r.ref === ref.ref && r.sha === ref.sha);
    if (match) {
      log("dispatch.run_branch_exception", {
        task: taskId,
        reason: "plan-filing-run-branch-exception",
        ref: ref.ref,
        sha: ref.sha,
        pr_number: match.prNumber,
      });
    } else {
      const reason = orphanRunBranchReleaseReason(ref, orphan);
      if (reason !== undefined && !reportedRefs.has(ref.ref)) {
        reportedRefs.add(ref.ref);
        log("dispatch.run_branch_exception", { task: taskId, reason, ref: ref.ref, sha: ref.sha });
      }
    }
  }
}

/** Exact `run-<id>-<epochMs>` refs belonging to a CLOSED AND UNMERGED pull request, parsed
 *  from one batched, paginated `pulls?state=closed` sweep (W1-T1207). INVARIANT: only this one state
 *  is named — GitHub deletes a MERGED PR's head so it never reaches {@link runBranchTaskIds}'s sweep,
 *  and an OPEN or DRAFT PR is work in flight that must keep blocking. Rows are `<head-ref>\t<unmerged>`
 *  with `unmerged` the literal `"true"`; anything else is skipped rather than thrown. */
// Why: why a merged head self-clears and an open one must not (W1-T1207) — docs/forensics/drain.md.
export function closedUnmergedRunBranchRefs(closedPrRows: string): ReadonlySet<string> {
  const refs = new Set<string>();
  for (const rawLine of closedPrRows.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const [ref, unmerged] = line.split("\t");
    if (!ref || unmerged !== "true") continue;
    const id = taskIdFromRunBranch(ref);
    if (id !== undefined) refs.add(ref);
  }
  return refs;
}

/** W1-T8514: the measurements behind a reservation's release. Every figure is a measured run length. */
export interface PriorityBackfillEstimates {
  /** Measured run lengths (ms) of this task's own earlier runs; empty when it has none. */
  runLengthsMs(taskId: string): readonly number[];
  /** Measured run lengths (ms) across the fleet. */
  fleetRunLengthsMs(): readonly number[];
  /** How long an occupied lane's task has run; undefined for a task that is not in flight yet. */
  elapsedMs(taskId: string): number | undefined;
}

/** W1-T8514: one candidate held off the files a waiting higher-priority candidate needs. */
export interface PriorityDeferral {
  task: Task;
  waiting: Task;
  holders: string[];
  paths: string[];
  expectedDurationMs?: number;
  expectedStartMs?: number;
}

/** W1-T8514: a reservation lifted so `task` may start despite the waiting candidate. */
export interface PriorityReservationRelease {
  task: Task;
  waiting: Task;
  reason: "finishes_before_waiting_start" | "holder_outran_history";
}

/** Optional in-flight-skip controls for {@link nextRunnable} (W1-T80). */
export interface NextRunnableOpts extends TaskPreconditionOptions {
  /** W1-T6358: renew the command-owned ledger snapshot before walking any candidates. */
  beginSelectionPass?: () => void;
  /** W1-T14419: observation ONLY. Runs one inline eligibility guard's boolean predicate under `name` so a caller can
   *  time it. Omitted, each guard runs as a direct call. It must return `check()`'s value and no decision reads the
   *  timing it takes; every `onFiltered`/`onSkip` callback stays outside the timed call. */
  timeGuard?: <T>(name: string, check: () => T) => T;
  onPreconditionUnmet?: (task: Task, unmet: UnmetTaskPrecondition) => void;
  /** W1-T3412: already-proved, pure ranking evidence. Omitted means historic priority/scope/id
   * ordering exactly; neither the selector nor {@link compareDispatch} may read history itself. */
  dispatchValueContext?: DispatchValueContext;
  /** W1-T10028: the eligible tasks in the order the selector used, and the context whose slots were dealt over
   * them. Observation only; a reader of the pick (the `dispatch.pick_scored` row) reads rank and pass from here. */
  onEligibleOrdered?: (ordered: readonly Task[], context: DispatchValueContext | undefined) => void;
  /** Returns the open PR number for a task whose latest PR is currently OPEN. */
  isOpenPr?: OpenPrCheck;
  /** Tasks holding a pending pre-PR handoff receipt (daemon.ts `pendingWorkerBoundaryHandoffs`): a run of each
   *  was yielded by the harness before its pull request opened. They are walked ahead of every fresh start, in
   *  their own dispatch order. Ordering only: each still passes the whole eligibility chain. */
  resumableTaskIds?: ReadonlySet<string>;
  /** W1-T12551: the queue judge's staleness and the trailing starts. Omitted, the order is {@link dispatchOrder}'s. */
  machineShare?: MachineShareInput;

  /** W1-T2675: failed credit reads forbid dispatch. TRAP: {@link MergedSet}'s
   *  `projection.get(id)?.merged ?? false` collapses `deriveStatus`'s indeterminate read into
   *  "not merged", admitting shipped work. Optional. */
  // Why: the #3512 rebuild lifecycle this closes (W1-T2675) — docs/forensics/drain.md.
  isCreditIndeterminate?: (taskId: string) => boolean;

  /** W1-T2397: an open sibling outside this task's run branch, from `StatusProjection.openSiblingBuild`.
   *  INVARIANT: observation AFTER selection via {@link onOpenSiblingBuild}, never eligibility or `isOpenPr`. */
  // Why: the naive eligibility widening W1-T2397 declined on measurement — docs/forensics/drain.md.
  openSiblingBuildFor?: (taskId: string) => OpenSiblingBuild | undefined;
  /** W1-T2397: called once, for the task actually being dispatched, when {@link openSiblingBuildFor}
   *  reports an open sibling. Omitted, dispatch is byte-identical to before this existed. */
  onOpenSiblingBuild?: (task: Task, sibling: OpenSiblingBuild) => void;
  /** Task ids this drain already continued past ({@link NON_HALTING_VERDICTS}) — never offered
   *  again in the same pass. Omit ⇒ no exclusion, exactly as before this existed. */
  excludeIds?: ReadonlySet<string>;
  /** W1-T3959: a durable, terminal pre-dispatch refusal whose recorded contract still equals this
   * task. The daemon builds this predicate once per selection pass; no direct `runTask` caller
   * supplies it, so an explicit rerun remains an explicit retry. */
  isTerminalPreDispatchRefusalHeld?: (task: Task) => boolean;
  /** Called once per task excluded because of an open PR — for ledger/console legibility. */
  onSkip?: (task: Task, prNumber: number) => void;
  /** W1-T119: true when this task's own GitHub read is INDETERMINATE — a genuine read failure
   *  (rate limit, network, auth), never a clean "no evidence". Dispatching then risks re-running
   *  merged work, the throttle-reads-as-not-merged spend event this guard prevents. Optional. */
  isIndeterminate?: (taskId: string) => boolean;
  isIndependentFailureBlocked?: (taskId: string) => boolean;
  /** Called once per task excluded for an indeterminate read, in place of dispatching it —
   *  mirrors `onSkip`/`onCircuitBreak`'s legibility contract. */
  onIndeterminate?: (task: Task) => void;
  /** The per-task dispatch CIRCUIT BREAKER (MASTER-PLAN P29(ii)): true when this task has been
   *  dispatched the policy-capped number of times with no new owned PR since (status.ts's
   *  `isDispatchBreakerTripped`, ledger-derived, so it survives a process restart). Optional. */
  isCircuitTripped?: (taskId: string) => boolean;
  /** Called once per task whose breaker is tripped. The real wiring escalates one deduped
   *  needs-human issue naming the loop; dispatch never proceeds for that task. */
  onCircuitBreak?: (task: Task) => void;
  /** What the breaker SAW, from the same memoised evaluation the predicates answered from
   *  (run-task.ts's `breakerGateFor().detailFor`), never a second call. Spread onto the refusal row
   *  so it records the count, the bound and which outcome was reached. Optional. */
  breakerDetail?: (taskId: string) => Record<string, unknown> | undefined;
  /** THE LIFETIME DISPATCH CAP (W1-T271): true when this task has EVER been dispatched the
   *  policy-capped number of times (status.ts's `isLifetimeDispatchCapExceeded`). A second backstop
   *  beside `isCircuitTripped`, never a replacement — the streak breaker resets on every new owned
   *  PR, so it is blind to a task that re-dispatches forever while merging a no-op. Optional. */
  // Why: the W1-T254 incident this cap exists to catch (W1-T271) — docs/forensics/drain.md.
  isLifetimeCapExceeded?: (taskId: string) => boolean;
  /** Called once per task excluded by the lifetime cap — mirrors `onCircuitBreak`'s contract. */
  onLifetimeCapExceeded?: (task: Task) => void;
  /** W1-T4025: records repeated attributable work for an asynchronous judge/follow-up route. It
   * never changes eligibility; the old cap callback remains an observation compatibility seam. */
  onLifetimePressure?: (task: Task) => void;
  /** W1-T4818: called for a `verify: auto` task whose every proof greps its own shard — a record
   *  with nothing for a worker to build. Observation only; the decline itself is the chain's. */
  onRecordTaskRouted?: (task: Task) => void;
  /** W1-T5351: called for a task whose `files:` names a `.github/workflows/` path — the fleet App has
   *  no `workflows` permission, so only an operator can build it. Observation only, like the above. */
  onOperatorBuildRouted?: (task: Task) => void;
  /** Called once per task declined by one of the formerly-silent conditions, with the first-match
   *  reason (see {@link tallyDispatchFilters}). Observation only: it changes no task's eligibility. */
  onFiltered?: (task: Task, reason: DispatchFilterReason) => void;
  /** W1-T3206 — ids an operator RELEASED via `rmd approve`'s `ratify.approved` rows
   *  ({@link releasedTaskIds}). Absent = today's behaviour: adds a door, never removes the wall. */
  releasedIds?: ReadonlySet<string>;
  /** W1-T988 — the repo this daemon targets (`DaemonTarget.repo`). Optional by design: omitted, the
   *  guard does not fire. {@link normalizeRepoName} reduces a slug to its bare name before comparing. */
  targetRepo?: string;
  /** W1-T951: true when this already-merged task's durable credit (status.ts's
   *  `isSinglePathCredited`) rests on EXACTLY ONE path — a trailer XOR a head ref. Consulted only on
   *  the `"already-merged"` decline, so it can never change eligibility. Optional. */
  isSinglePathCredit?: (taskId: string) => boolean;
  /** Called ALONGSIDE, never instead of, `onFiltered(task, "already-merged")`. A task credited by
   *  one path is indistinguishable from one credited by both until that path disappears (GitHub
   *  deletes the head ref on merge), so this is where a caller can notice the fragile population. */
  // Why: the discoverable-signal design and its rationale (W1-T951) — docs/forensics/drain.md.
  onSinglePathCredit?: (task: Task) => void;
  /** W1-T2675: resolves the {@link AlreadyMergedCredit} for a task {@link MergedSet} already
   *  refused, so it can never change eligibility. Undefined when the caller holds no such detail,
   *  and the refusal still fires, unnamed. INVARIANT: neither this probe nor its callback reads
   *  `t.status` or `t.retirement` — a shard's `status:` is not a completion signal. */
  creditFor?: (taskId: string) => AlreadyMergedCredit | undefined;
  /** Called ALONGSIDE, never instead of, `onFiltered(task, "already-merged")` when {@link creditFor}
   *  resolves a credit, so a caller can name the PR rather than print a bare refusal. */
  onAlreadyMergedCredit?: (task: Task, credit: AlreadyMergedCredit) => void;
  /** W1-T177 — an OPTIONAL fresh re-read of one in-flight PR's live GitHub state, never the cached
   *  snapshot, returning "OPEN"/"MERGED"/"CLOSED" or undefined on a failed read. INVARIANT: an
   *  unreadable state means "treat as in-flight, skip it", never "assume terminal, dispatch" — here
   *  a stale OPEN wrongly BLOCKS rather than wrongly spends, so the failure mode is a skip. */
  readLiveState?: (taskId: string, prNumber: number) => string | undefined;
  /** W1-T2286: each candidate's OBSERVED file scope, consulted only by {@link runnableCandidates}'
   *  packing. INVARIANT: it must be the SAME map handed to `partitionByFileOverlap` downstream, or
   *  the pack picks a candidate the real partition then serializes away. Omitted, each candidate is
   *  scored on its bare declaration. */
  observedByTask?: ObservedScopeByTask;
  /** W1-T8502: tasks that already occupy a lane. They only constrain {@link runnableCandidates}' pack,
   *  which prefers candidates disjoint from them too, and are never returned (matched by id). Absent or
   *  empty, the pack is byte-identical to the pack without it. */
  inFlight?: readonly Task[];
  /** W1-T14654: the lane total the expedite share is derived from. Absent, `inFlight.length + limit`: right for a
   *  pass that fills the free lanes, too many for a refill whose pool spans every lane. */
  expediteLanes?: number;
  expeditesOnly?: boolean;
  /** W1-T14654: observation only, once per returned task the expedite lane admitted. */
  onExpedited?: (task: Task, start: ExpeditedStart) => void;
  previousStartExpedited?: boolean;
  readySinceById?: ReadonlyMap<string, number>;
  onExpediteYielded?: (row: ExpediteYield) => void;
  /** W1-T8514: measured run lengths for the priority reservation's backfill release. Absent, a reservation
   *  holds without release. */
  priorityBackfill?: PriorityBackfillEstimates;
  /** W1-T8514: fired once per candidate deferred because a strictly higher-priority candidate, skipped for
   *  overlap, needs its files. */
  onDeferredForPriority?: (deferral: PriorityDeferral) => void;
  /** W1-T8514: fired once per reservation lifted by the measured backfill bound. */
  onPriorityReservationReleased?: (release: PriorityReservationRelease) => void;
  /** W1-T8771: observation only, once for each eligible task a later collected task passes. */
  onPassedOver?: (task: Task, detail: PassedOverDetail) => void;
  /** Called once per task whose CACHED in-flight snapshot this live re-check overturned — one
   *  PR-level observation, fired for every terminal state whatever the task's eligibility resolves
   *  to (W1-T1035's crediting MERGED read still fires it). The real wiring corrects the ledgered
   *  reason from "open-pr" to the observed state. */
  onStoodDown?: (task: Task, prNumber: number, state: string) => void;
  /** W1-T1035: after a fresh MERGED read, true credits this task despite the stale pass projection,
   *  excluding it before `dispatch.refused_already_merged`. False/omitted keeps it admitted (W1-T177:
   *  the merge credits someone else). OPEN remains in flight; CLOSED credits nobody.
   *  FALSIFIER: test/drain.test.ts's three W1-T177 assertions must keep passing untouched. */
  // Why: the 24-of-32 stood-down-then-refused measurement (W1-T1035) — docs/forensics/drain.md.
  isLiveMergeCredited?: (taskId: string, prNumber: number) => boolean;
  /** Called once per task EXCLUDED because `isLiveMergeCredited` confirmed the stale-credit case,
   *  fired ALONGSIDE `onStoodDown` so "still runnable" and "now excluded" are told apart. */
  onStaleCreditExcluded?: (task: Task, prNumber: number, state: string) => void;
  /** W1-T534: origin run-branch backstop AUGMENTS `isOpenPr` across stale projection/pre-PR windows.
   *  Use ONE sweep per pass with {@link stillBlockedByPushedRunBranch}; closed-unmerged releases
   *  are exact refs. W1-T1207: age ALONE never releases; {@link orphanRunBranchReleased} requires
   *  proven no-PR evidence at the exact sha, age and no live run (12 orphans: 372 refusals in 23h). */
  hasPushedRunBranch?: (taskId: string) => boolean;
  /** W1-T534: once per excluded task, log `dispatch.skipped` without a PR number; SKIP, never terminal.
   *  W1-T1205: also fire `onFiltered(t, "run-branch-already-pushed")` for the neutral tally. */
  onSkipRunBranch?: (task: Task) => void;
}

/** Measured stride passes first when a ready cost-of-delay context exists, else priority first (W1-T4064, W1-T9323). Without readable evidence,
 * the historic scope/id order remains deterministic; the comparator performs no reads. */
// Why: the shard-starvation defect this replaces and what sorting by id costs — docs/forensics/drain.md.
export function dispatchOrder(tasks: readonly Task[], context?: DispatchValueContext, resumable?: ReadonlySet<string>): Task[] {
  const ordered = [...tasks].sort((a, b) => compareDispatch(a, b, context));
  if (resumable === undefined || resumable.size === 0) return ordered;
  // Resume yielded pre-PR lane owners first (W1-T9089/W1-T9757: restart cost 6.8h, 2026-10-17).
  return [...ordered.filter((t) => resumable.has(t.id)), ...ordered.filter((t) => !resumable.has(t.id))];
}

/** W1-T12551 starting values from the 2026-11-13 flow-ledger research: 0 of 54 garden-origin tasks built in 14 days.
 *  W1-T12835: the share is standing, stale judge or not (operator ruling 2026-11-15, "Always reserve 1 in 4").
 *  It is of run starts, so it scales with them; QUEUE_JUDGE_STALE_MS now only labels the move row. */
export const MACHINE_DISPATCH_SHARE = 0.25;
export const QUEUE_JUDGE_STALE_MS = 6 * 60 * 60_000;
export const MACHINE_SHARE_WINDOW_MS = 24 * 60 * 60_000;
export const MACHINE_SHARE_STEP = "dispatch.machine_share";

export interface MachineShareStart { taskId: string; authorClass: string | undefined; atMs?: number }
export interface MachineShareMove {
  share: number; machine_starts: number; starts: number; queue_judge_fresh: boolean; queue_judge_stale_ms?: number;
  /** W1-T13992: present when a running task blocked at least one machine task. `startable` false means it blocked them
   *  all, so the start goes to ordinary work; `machine_tried` counts the tasks checked, the startable one included. */
  startable?: boolean;
  machine_tried?: number;
  blocked?: MachineShareBlocked[];
  /** W1-T13992: the machine task oldest-first would have moved, when it is not the one moved. */
  oldest_task_id?: string;
}
/** W1-T13992: one machine task the reserved start passed over: the running tasks that hold its files, and the files. */
export interface MachineShareBlocked { task_id: string; held_by: string[]; paths: string[] }
export interface MachineShareInput {
  queueJudgeStaleMs: number | undefined;
  /** Undefined when the rows may not hold every start in the window: the share is then unknown and not applied. */
  starts: readonly MachineShareStart[] | undefined;
  nowMs?: () => number;
  recordStart?: (task: Task, atMs: number) => void;
  onMoved?: (task: Task, move: MachineShareMove) => void;
}

/** The caller supplies complete start evidence, including rotations; count every start in the trailing window. */
export function machineShareStarts(rows: readonly Record<string, unknown>[], tasksById: ReadonlyMap<string, Task>, nowMs: number): MachineShareStart[] {
  const starts: MachineShareStart[] = [];
  for (const r of rows) {
    if (r.step !== "run.start" || typeof r.task_id !== "string" || typeof r.ts !== "string") continue;
    const at = Date.parse(r.ts);
    if (!(at <= nowMs && nowMs - at <= MACHINE_SHARE_WINDOW_MS)) continue;
    starts.push({ taskId: r.task_id, authorClass: tasksById.get(r.task_id)?.author_class, atMs: at });
  }
  return starts;
}

/** W1-T13992: the reserved start goes to the first machine task, in dispatch order, whose files no running task holds.
 *  Oldest-first gave it to one task whatever held that task, so while a running build held its file the start went to
 *  ordinary work and no other machine task was tried (W1-T16578 on fix.ts, 2026-12-21). When every machine task is
 *  blocked, the best-ordered one leads, the pack serializes it and ordinary work starts. */
function bestOrderedMachineTask(
  machine: readonly Task[], inFlight: readonly Task[], observedByTask: ObservedScopeByTask,
): { pick: Task | undefined; startable: boolean; blocked: MachineShareBlocked[] } {
  const blocked: MachineShareBlocked[] = [];
  for (const task of machine) {
    const holders = inFlight.filter((held) => !isDisjointFromEvery([held], task, observedByTask));
    if (holders.length === 0) return { pick: task, startable: true, blocked };
    blocked.push({ task_id: task.id, held_by: holders.map((h) => h.id), paths: [...new Set(holders.flatMap((h) => overlapPaths(h, task, observedByTask)))] });
  }
  return { pick: machine[0], startable: false, blocked };
}

/** The task oldest-first would have moved, which the move row names when it differs from the pick (W1-T13992). */
function oldestMachineTask(machine: readonly Task[], context: DispatchValueContext | undefined): Task | undefined {
  const age = (t: Task) => context?.costOfDelayInputsByTaskId?.get(t.id)?.filing_age_ms;
  const dated = machine.filter((t) => age(t) !== undefined);
  return dated.length > 0 ? dated.reduce((a, b) => (age(b)! > age(a)! ? b : a))
    : [...machine].sort((a, b) => idOrdinal(a.id).workstream - idOrdinal(b.id).workstream || idOrdinal(a.id).ordinal - idOrdinal(b.id).ordinal)[0];
}

/** INVARIANT the-share-never-grants-eligibility: `ordered` is already the eligible set, and only its order changes.
 *  W1-T16812: a `closed` record (W1-T16030) can never start, so it is filtered out before the pick is chosen. */
function applyMachineShare(ordered: Task[], opts: NextRunnableOpts, closed: ReadonlySet<string>): Task[] {
  const input = opts.machineShare;
  if (input === undefined || input.starts === undefined) return ordered;
  const staleMs = input.queueJudgeStaleMs;
  const currentStarts = input.starts;
  const nowMs = input.nowMs?.();
  const starts = nowMs === undefined ? currentStarts : currentStarts.filter((s) =>
    s.atMs === undefined || (s.atMs <= nowMs && nowMs - s.atMs <= MACHINE_SHARE_WINDOW_MS));
  const machineStarts = starts.filter((s) => s.authorClass === "machine").length;
  if (starts.length > 0 && machineStarts / starts.length >= MACHINE_DISPATCH_SHARE) return ordered;
  const resumable = opts.resumableTaskIds ?? new Set<string>();
  const inFlight = opts.inFlight ?? [];
  const inFlightIds = new Set(inFlight.map((t) => t.id));
  const machine = ordered.filter((t) => t.author_class === "machine" && !closed.has(t.id) && !resumable.has(t.id) && !inFlightIds.has(t.id));
  const { pick, startable, blocked } = bestOrderedMachineTask(machine, inFlight, opts.observedByTask ?? NO_OBSERVED_SCOPE);
  if (pick === undefined) return ordered;
  const lead = ordered.filter((t) => resumable.has(t.id));
  const next = [...lead, pick, ...ordered.filter((t) => t !== pick && !resumable.has(t.id))];
  // A pass where no machine task can start is reported even when the order does not change, or the lost start is silent.
  if (!startable || next.some((t, i) => t !== ordered[i])) {
    const oldest = oldestMachineTask(machine, opts.dispatchValueContext);
    input.onMoved?.(pick, { share: MACHINE_DISPATCH_SHARE, machine_starts: machineStarts, starts: starts.length,
      queue_judge_fresh: !(staleMs !== undefined && staleMs > QUEUE_JUDGE_STALE_MS), ...(staleMs === undefined ? {} : { queue_judge_stale_ms: staleMs }),
      ...(blocked.length === 0 ? {} : { startable, machine_tried: blocked.length + (startable ? 1 : 0), blocked }),
      ...(oldest === undefined || oldest === pick ? {} : { oldest_task_id: oldest.id }) });
  }
  return next;
}

/** W1-T14654 (operator ruling 2026-11-24, "Expedite lane"): the row an expedited start writes. */
export const EXPEDITED_STEP = "dispatch.expedited";
export const EXPEDITE_YIELDED_STEP = "dispatch.expedite_yielded";
const OPERATOR_RULING_ORIGIN = "operator-ruling#";

/** W1-T15171: only a declared `expedite` string passes a WIP hold; an operator-ruling origin alone does not. */
export function declaredExpediteReason(task: Task): string {
  return typeof task.expedite === "string" ? task.expedite.trim() : "";
}

/** Why a task goes ahead of the stride order: its trimmed `expedite` text, else "operator ruling" for an
 *  operator-ruling origin, else undefined. Only a non-blank string declares an expedite. */
export function expediteReason(task: Task): string | undefined {
  const declared = declaredExpediteReason(task);
  if (declared !== "") return declared;
  return typeof task.origin === "string" && task.origin.startsWith(OPERATOR_RULING_ORIGIN) ? "operator ruling" : undefined;
}

/** One expedited pick: `share` = max(1, lanes - 1) expedited tasks may be in flight, `expedited_in_flight` already are. */
export interface ExpeditedStart { reason: string; lanes: number; share: number; expedited_in_flight: number }

interface ExpediteYield {
  expedited: string;
  ordinary: string;
  expedited_wait_ms: number | null;
  ordinary_wait_ms: number | null;
  lanes: number;
}

function readyWait(nowMs: number, readySince: number | undefined): number | null {
  return readySince !== undefined && Number.isFinite(readySince) ? nowMs - readySince : null;
}

/** INVARIANT holds-still-hold: `ordered` is already the eligible set. Expedited tasks move to the front in their own
 *  order, after any resumable lead, up to the lanes the share leaves; the ones past it sit this pass out, so the
 *  ordinary queue keeps a lane when the target allows it. At one lane an expedited start can yield the next turn.
 *  W1-T16812: neither side of a yield is a `closed` record (W1-T16030), which can never start. */
function applyExpediteLane(ordered: Task[], limit: number, inFlight: readonly Task[], opts: NextRunnableOpts,
  closed: ReadonlySet<string>): { ordered: Task[]; lane?: Omit<ExpeditedStart, "reason"> } {
  const inFlightIds = new Set(inFlight.map((t) => t.id));
  const expedited = ordered.filter((t) => !inFlightIds.has(t.id) && expediteReason(t) !== undefined);
  if (expedited.length === 0) return { ordered };
  const lanes = opts.expediteLanes ?? inFlight.length + limit;
  const share = Math.max(1, lanes - 1);
  const running = inFlight.filter((t) => expediteReason(t) !== undefined).length;
  const admitted = new Set(expedited.slice(0, Math.max(0, share - running)));
  const resumable = opts.resumableTaskIds ?? new Set<string>();
  const kept = ordered.filter((t) => admitted.has(t) || !expedited.includes(t));
  const next = [
    ...kept.filter((t) => resumable.has(t.id)),
    ...kept.filter((t) => admitted.has(t) && !resumable.has(t.id)),
    ...kept.filter((t) => !admitted.has(t) && !resumable.has(t.id)),
  ];
  const lane = { lanes, share, expedited_in_flight: running };
  if (share >= lanes && opts.previousStartExpedited && admitted.size > 0) {
    const head = expedited.find(t => admitted.has(t) && !closed.has(t.id));
    const ordinary = kept.find(t => !inFlightIds.has(t.id) && !admitted.has(t) && !closed.has(t.id));
    if (head !== undefined && ordinary !== undefined) {
      const nowMs = (opts.clock ?? systemClock).now();
      const expeditedWait = readyWait(nowMs, opts.readySinceById?.get(head.id));
      const ordinaryWait = readyWait(nowMs, opts.readySinceById?.get(ordinary.id));
      if (expeditedWait === null || ordinaryWait === null || ordinaryWait > expeditedWait) {
        opts.onExpediteYielded?.({
          expedited: head.id, ordinary: ordinary.id, expedited_wait_ms: expeditedWait, ordinary_wait_ms: ordinaryWait, lanes,
        });
        return { ordered: [ordinary, ...next.filter(t => t !== ordinary)], lane };
      }
    }
  }
  return { ordered: next, lane };
}

/** Total order. With a ready cost-of-delay context (W1-T9323): stride pass, priority as the first tiebreak,
 * then scope/id. Without one, or on a fallback context: priority, stride, then scope/id as before.
 * Unscored tasks follow the scored population. */
export function compareDispatch(a: Task, b: Task, context?: DispatchValueContext): number {
  const strideFirst = context?.stridePassByTaskId !== undefined && !context.costOfDelayFallback;
  if (strideFirst) {
    const byStride = compareStride(a, b, context);
    if (byStride !== 0) return byStride;
  }
  const pa = a.priority ?? Number.POSITIVE_INFINITY;
  const pb = b.priority ?? Number.POSITIVE_INFINITY;
  if (pa !== pb) return pa - pb;
  if (!strideFirst) {
    const byStride = compareStride(a, b, context);
    if (byStride !== 0) return byStride;
  }
  const ua = undeclaredScopeLast(a);
  const ub = undeclaredScopeLast(b);
  if (ua !== ub) return ua - ub;
  // W1-T3412: value is a tie-break only after explicit operator priority and declared scope. A
  // score missing on either side cannot be treated as zero or as evidence that one class is bad.
  const va = context?.costOfDelayFallback ? undefined : measuredDispatchValue(a, context);
  const vb = context?.costOfDelayFallback ? undefined : measuredDispatchValue(b, context);
  if (va !== undefined && vb !== undefined && va !== vb) return vb - va;
  // The fanout term is meaningful only when a complete calibration produced a context. An empty
  // context is the fail-closed fallback: it preserves the former id order byte for byte.
  if (context && !context.costOfDelayFallback) {
    const fa = context.openDependentFanoutByTaskId.get(a.id) ?? 0;
    const fb = context.openDependentFanoutByTaskId.get(b.id) ?? 0;
    if (fa !== fb) return fb - fa;
  }
  const na = idOrdinal(a.id);
  const nb = idOrdinal(b.id);
  if (na.workstream !== nb.workstream) return na.workstream - nb.workstream;
  if (na.ordinal !== nb.ordinal) return na.ordinal - nb.ordinal;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareStride(a: Task, b: Task, context: DispatchValueContext | undefined): number {
  const sa = context?.stridePassByTaskId?.get(a.id);
  const sb = context?.stridePassByTaskId?.get(b.id);
  if (context?.stridePassByTaskId && (sa === undefined) !== (sb === undefined)) return sa === undefined ? 1 : -1;
  if (sa !== undefined && sb !== undefined && sa !== sb) return sa - sb;
  return 0;
}

/** W1-T476: 1 when `t.files` is absent or empty, else 0 — an undeclared-scope task sorts LAST in its
 *  priority tier rather than by the accident of its id. `overlappingPaths`' fail-closed treatment is
 *  unchanged; this only stops one such task starving every lane from the queue head.
 *  FALSIFIER: the name is grepped by this task's own acceptance criterion. */
// Why: the measured 1-lane-of-11 starvation (W1-T476) — docs/forensics/drain.md.
function undeclaredScopeLast(t: Task): number {
  return t.files === undefined || t.files.length === 0 ? 1 : 0;
}

/** Workstream-aware id ordinal: `W<workstream>-T<ordinal>` parses into its two numeric parts,
 *  compared workstream first. An id that does not match sorts after every id that does, then
 *  lexicographically via {@link compareDispatch}'s final tiebreak. */
// Why: the trailing-digit accident where W2-T1 outranked W1-T400 — docs/forensics/drain.md.
function idOrdinal(id: string): { workstream: number; ordinal: number } {
  const m = /^W(\d+)-T(\d+)/.exec(id);
  if (!m) return { workstream: Number.MAX_SAFE_INTEGER, ordinal: Number.MAX_SAFE_INTEGER };
  return { workstream: Number(m[1]), ordinal: Number(m[2]) };
}

/** W1-T2397 — the open-sibling observation, fired for a task the pass has ALREADY chosen.
 *  INVARIANT: one emitter for both selectors, which is what stops the drain's single-lane pick and
 *  the daemon's batch pick drifting. A throw is caught: a wrong warn costs one line, and a warn that
 *  cost a dispatch would invert the argument for having it. */
function observeOpenSibling(t: Task, opts: NextRunnableOpts): void {
  const sibling = opts.openSiblingBuildFor?.(t.id);
  if (!sibling || !opts.onOpenSiblingBuild) return;
  try {
    opts.onOpenSiblingBuild(t, sibling);
  } catch {
    /* an observation that throws is still only an observation */
  }
}

export function nextRunnable(plan: Plan, isMerged: MergedSet, opts: NextRunnableOpts = {}): Task | undefined {
  const { ordered, closed } = dispatchEligibleCandidates(plan, isMerged, opts, true);
  // W1-T16030: one lane, run in sequence, so a closed record holds no lane here: the serial picks are origin/main's
  // serial picks less the closed record (holding the only lane would stop the drain with queued work left).
  const t = ordered.find((candidate) => !closed.has(candidate.id));
  if (t === undefined) return undefined;
  // W1-T2397: observe, then dispatch anyway. Placed AFTER eligibility said yes and BEFORE the task
  // is returned unchanged, so it is structurally incapable of changing the answer.
  observeOpenSibling(t, opts);
  return t;
}

/** Why the eligibility filter declined a task, first-match — see {@link tallyDispatchFilters}.
 *  Most arms are conditions that used to return silently; every other filter reports through its own
 *  `onXxx` callback. `"run-branch-already-pushed"` (W1-T1205) is reported both ways on purpose,
 *  because nothing is in flight and nothing clears it. `"retired"` (W1-T2474) is `"blocked"`'s own
 *  split: a `blocked` task carrying a `retirement` ruling is refused identically, only named apart.
 *  TRAP: two census tests pin this arm list by slicing the declaration at its FIRST semicolon, so no
 *  comment between the arms may contain one. The falsifiers are
 *  test/queue-head-names-a-circuit-broken-refusal.test.ts and test/status-board.test.ts. */
export type DispatchFilterReason =
  | "already-merged"
  | "verify-not-auto"
  | "blocked"
  | "retired"
  | "unmet-deps"
  | "continued-this-pass"
  // W1-T988: the task names a repo this daemon does not target. Not multi-repo support and not
  // routing — see `taskTargetsRepo`'s own doc.
  | "foreign-repo"
  // W1-T2675 — distinct from "already-merged", and the distinction is the point. That reason means
  // the credit projection SAW a merge, while this one means it could not look, which is not
  // evidence of absence. TRAP: never write a semicolon inside this union — see the doc above.
  | "credit-indeterminate"
  | "held-pre-dispatch-refusal"
  | "run-branch-already-pushed"
  // W1-T5351: the task edits a workflow file, which the fleet App cannot push. Built by an operator.
  | "operator-build"
  // W1-T16030: the record's own status says done or merged, but its id has no merged credit.
  | "status-done-without-credit"
  // W1-T14015: a person set dispatch_hold on the record. A choice, not a fault, so it never counts as starvation.
  | "held";

/** How many ids each bucket names before truncating — a count tells the operator something is
 *  wrong, ids tell him WHICH, and 8 keeps the line readable against today's largest bucket (18). */
export const IDLE_REASON_ID_CAP = 8;

/** One bucket: how many were declined for this reason, and (bounded) which. */
export interface IdleReasonBucket {
  count: number;
  ids: string[];
  truncated: number;
}

export type IdleReasonTally = Record<DispatchFilterReason, IdleReasonBucket>;

/** Tally first-match declines only: an already-merged, non-auto task counts under already-merged.
 *  Exhaustive evaluation would walk the graph on the hot path for reasons that did not block. */
export function tallyDispatchFilters(): {
  onFiltered: (task: Task, reason: DispatchFilterReason) => void;
  snapshot: () => IdleReasonTally;
  signature: () => string;
  all: () => Record<DispatchFilterReason, string[]>;
} {
  const seen: Record<DispatchFilterReason, string[]> = {
    "already-merged": [],
    "verify-not-auto": [],
    blocked: [],
    retired: [],
    "unmet-deps": [],
    // W1-T988: present in the SNAPSHOT, never in idle-reasons-panel.ts's `IDLE_REASON_ORDER`.
    // TRAP: that asymmetry is load-bearing. The panel returns `kind: "unknown"` the moment any listed
    // key is missing from a row, so adding a key there makes every historical row unreadable.
    "foreign-repo": [],
    "continued-this-pass": [],
    "credit-indeterminate": [],
    "held-pre-dispatch-refusal": [],
    "run-branch-already-pushed": [],
    "operator-build": [],
    "status-done-without-credit": [],
    held: [],
  };
  const snapshot = (): IdleReasonTally =>
    (Object.keys(seen) as DispatchFilterReason[]).reduce((acc, r) => {
      const all = seen[r];
      acc[r] = { count: all.length, ids: all.slice(0, IDLE_REASON_ID_CAP), truncated: Math.max(0, all.length - IDLE_REASON_ID_CAP) };
      return acc;
    }, {} as IdleReasonTally);
  return {
    onFiltered: (task, reason) => seen[reason].push(task.id),
    snapshot,
    // The CHANGE key: the daemon re-emits only when this differs, so an unchanged picture does not
    // repeat 390 times. Ids are included so a swap of equal-sized buckets still counts as a change.
    signature: () => JSON.stringify(seen),
    // W1-T17269: every declined id, uncapped, for the daily frontier summary.
    all: () => Object.fromEntries(Object.entries(seen).map(([r, ids]) => [r, [...ids]])) as Record<DispatchFilterReason, string[]>,
  };
}

/** W1-T988: canonical bare repo name; tasks carry no owner to compare.
 *  TRAP: raw-string comparison strands tasks for `--repo owner/name` (`resolveDaemonTarget`). */
export function normalizeRepoName(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  const lastSegment = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  return lastSegment.toLowerCase();
}

/**
 * W1-T13585 — the boot plan read of a daemon whose target is another repository. That repository's plan can
 * carry tasks of other repositories (remudero-ops holds core's tasks) that depend on ids it cannot hold; such a
 * task can never dispatch here ({@link taskTargetsRepo}), so its unseen dependency is kept, not thrown. A task of
 * the target itself still fails the read with loadPlan's PlanError. Quarantine is unchanged.
 */
export function loadTargetPlanQuarantiningDuplicates(path: string, targetRepo: string): ReturnType<typeof loadPlanQuarantiningDuplicates> {
  return loadPlanQuarantiningDuplicates(path, undefined, undefined, keepsForeignTaskUnseenDependency(targetRepo));
}

/** W1-T14712 — the keep rule of every plan read for `targetRepo`: exactly the tasks dispatch refuses as another
 *  repository's ({@link taskTargetsRepo}, the same comparison) keep a dependency the plan does not hold. A task of the
 *  target, or one naming no repository, resolves strictly. INVARIANT only-foreign-tasks-keep-unseen-deps. */
export function keepsForeignTaskUnseenDependency(targetRepo: string): KeepsUnseenDependency {
  return (task) => !taskTargetsRepo(task.repo, targetRepo);
}

/** W1-T14712 — the plan store a daemon's boot, lane, reload and tick reads share. A run of a foreign target's task syncs
 *  its plan through this store; strict, the ops catalog's core records (`repo: remudero`, depending on public ids)
 *  threw and every lane stopped the daemon with error. No foreign target (the daemon's own repo) keeps the strict store. */
export function targetPlanRevisionStore(foreignTargetRepo: string | undefined): PlanRevisionStore {
  return createPlanRevisionStore(foreignTargetRepo === undefined ? {} : { keepsUnseenDependency: keepsForeignTaskUnseenDependency(foreignTargetRepo) });
}

/** W1-T14712 — a foreign target's plan reload: loadPlan's strict read, keeping another repository's unseen dependency
 *  as its boot read does, so a changed ops catalog reloads instead of failing every reload. */
export function loadTargetPlanForReload(path: string, targetRepo: string): Plan {
  return reloadPlanKeepingUnseenDependencies(path, keepsForeignTaskUnseenDependency(targetRepo));
}

/** W1-T14575 — true only when stat answers ENOENT for BOTH the monolith and its sibling `tasks.d`: the shape of a
 *  repository onboarded maintain-only. Any other stat error, or either path present, is a plan that exists. */
export function targetPlanAbsent(path: string, stat: (p: string) => unknown = statSync): boolean {
  const missing = (p: string): boolean => {
    try {
      stat(p);
      return false;
    } catch (err) {
      // ENOENT is the absence this answers; any other stat error is a plan that exists but cannot be read,
      // so it answers false and the loader then refuses the boot with its own PlanError.
      return (err as NodeJS.ErrnoException)?.code === "ENOENT";
    }
  };
  return missing(path) && missing(join(dirname(path), "tasks.d"));
}

/** W1-T14575 — {@link loadTargetPlanQuarantiningDuplicates} for a daemon's boot: a target with no plan at all
 *  ({@link targetPlanAbsent}) loads an empty plan and writes one `daemon.plan_absent` row, so it boots and idles.
 *  A plan that is present but unreadable or malformed still throws the loader's PlanError. */
export function loadTargetPlanOrEmptyWhenAbsent(path: string, targetRepo: string,
  log: (step: string, extra?: Record<string, unknown>) => void, stat?: (p: string) => unknown): ReturnType<typeof loadPlanQuarantiningDuplicates> {
  if (!targetPlanAbsent(path, stat)) return loadTargetPlanQuarantiningDuplicates(path, targetRepo);
  log("daemon.plan_absent", { repo: targetRepo, plan_path: path });
  return { plan: { tasks: [], byId: new Map() }, quarantined: [] };
}

/** W1-T988: single-target safety guard, not multi-repo routing. Foreign tasks would otherwise edit
 *  the wrong checkout and open plausible PRs against the wrong repo. Absent target means no guard,
 *  never refuse-all, which would stop the fleet. */
// Why: the measured zero `repo` reads that made this reachable (W1-T988) — docs/forensics/drain.md.
export function taskTargetsRepo(taskRepo: string | undefined, targetRepo: string | undefined): boolean {
  if (targetRepo === undefined || targetRepo.trim() === "") return true; // no target ⇒ no guard
  if (taskRepo === undefined || taskRepo.trim() === "") return true; // nothing to compare ⇒ no guard
  return normalizeRepoName(taskRepo) === normalizeRepoName(targetRepo);
}

/** W1-T16030: the record's own status says done or merged; credit decides first, so this is one with no merged credit. */
export function hasClosedRecordStatus(task: Task): boolean {
  return task.status === "done" || task.status === "merged";
}

/** W1-T18461: the options a closed record's later guards run with. The record is already named once, as
 *  `status-done-without-credit`, and nobody can act on what a later guard would add, so each hook that names a task as
 *  held, broken or in need of a person is dropped: a finished task's old breaker trip paged as the blocker of a queue
 *  that had none. Every predicate stays, so the guards still give the same answer. */
function quietForClosedRecord(opts: NextRunnableOpts): NextRunnableOpts {
  return {
    ...opts,
    onFiltered: undefined,
    onCircuitBreak: undefined,
    onIndeterminate: undefined,
    onLifetimeCapExceeded: undefined,
    onLifetimePressure: undefined,
    onRecordTaskRouted: undefined,
    onOperatorBuildRouted: undefined,
  };
}

/** Shared, ordered eligibility chain for {@link nextRunnable} and {@link runnableCandidates}.
 *  Solo-ineligible tasks must never become concurrent candidates; guard order is load-bearing. */
function isDispatchEligible(plan: Plan, t: Task, isMerged: MergedSet, opts: NextRunnableOpts): boolean {
  // THE FORMERLY-SILENT DECLINES. `opts.onFiltered` is observation ONLY — every `return false`
  // below is byte-identical to before, in the same order, so no task's dispatchability changes.
  if (isMerged(t.id)) {
    // W1-T951: fires BEFORE `onFiltered`, like every other paired observation on this chain.
    // It never gates, so omitting `isSinglePathCredit` is byte-identical to before it existed.
    if (opts.isSinglePathCredit?.(t.id)) opts.onSinglePathCredit?.(t);
    // W1-T2675: NAME the credit under the same called-alongside, never-gating discipline. `t.status`
    // is never read here — `isMerged(t.id)`, a GitHub-derived read, already decided this.
    const credit = opts.creditFor?.(t.id);
    if (credit) opts.onAlreadyMergedCredit?.(t, credit);
    opts.onFiltered?.(t, "already-merged");
    return false;
  }
  // W1-T2675: THE CREDIT READ FAILED — refuse rather than guess. Placed immediately after the
  // already-merged arm because it answers the same question that arm just answered false to, and
  // ahead of every other filter because admitting a shipped task costs a full PR lifecycle to undo.
  if (opts.isCreditIndeterminate?.(t.id)) {
    opts.onFiltered?.(t, "credit-indeterminate");
    return false;
  }
  // W1-T16030: a closed status with no merged credit is never evidence of merge. It is NAMED here, once, so a
  // gardener-closed record cannot disappear under a later guard's reason; the rest of the chain still answers
  // exactly as on origin/main (quietly), because an eligible closed record keeps its lane there and the caller
  // withholds it from dispatch (see `closed` in dispatchEligibleCandidates).
  if (hasClosedRecordStatus(t)) {
    opts.onFiltered?.(t, "status-done-without-credit");
    return eligibleAfterCredit(plan, t, isMerged, quietForClosedRecord(opts));
  }
  return eligibleAfterCredit(plan, t, isMerged, opts);
}

/** The rest of {@link isDispatchEligible}'s chain, after the credit reads; guard order is load-bearing. */
function eligibleAfterCredit(plan: Plan, t: Task, isMerged: MergedSet, opts: NextRunnableOpts): boolean {
  const merged: import("./plan.js").MergedResolver = (task) => isMerged(task.id);
  // W1-T14419: each boolean predicate below runs through `guard` so a caller can time it under its own name. Absent
  // `opts.timeGuard` it is the direct call, and no callback runs inside the timed call.
  const guard = <T>(name: string, check: () => T): T => opts.timeGuard === undefined ? check() : opts.timeGuard(name, check);
  // CONTINUED THIS PASS (NON_HALTING_VERDICTS): a continued task is unmerged with an open PR, so
  // every later selection would offer it again — an unbounded re-dispatch inside one drain.
  // `isOpenPr` usually catches it but is optional; this guard needs no reads and cannot be omitted.
  if (guard("guard_exclude_ids", () => opts.excludeIds?.has(t.id))) {
    opts.onFiltered?.(t, "continued-this-pass");
    return false;
  }
  if (guard("guard_dispatch_hold", () => t.dispatch_hold === true)) {
    opts.onFiltered?.(t, "held");
    return false;
  }
  if (guard("guard_operator_release_contract_changed", () => operatorReleaseContractChanged(t))) {
    opts.onFiltered?.(t, "verify-not-auto");
    return false;
  }
  if (guard("guard_verify", () => t.verify !== "auto" && opts.releasedIds?.has(t.id) !== true)) {
    opts.onFiltered?.(t, "verify-not-auto");
    return false;
  }
  // W1-T4818: a record task (every proof greps its own shard) is never a worker's to build. It is
  // declined under the existing "verify-not-auto" name, the judge path a `verify: human` record
  // takes, so no new filter reason reaches the census tallies.
  if (guard("guard_record_task", () => t.verify === "auto" && isRecordTask(t))) {
    opts.onRecordTaskRouted?.(t);
    opts.onFiltered?.(t, "verify-not-auto");
    return false;
  }
  if (guard("guard_status_blocked", () => t.status === "blocked")) {
    // W1-T2474: SPLIT AT THE FILTER, NOT AT THE CENSUS. A `blocked` task carrying a `retirement`
    // ruling (plan.ts's `RETIREMENT_REASONS`, W1-T1287) will never be built, rather than being
    // dependency-stalled. Both refuse identically; only the NAME reported to `onFiltered` differs.
    // Ahead of the workflow guard: a closed record waits for no build, so it must not ask a person for one.
    opts.onFiltered?.(t, t.retirement !== undefined ? "retired" : "blocked");
    return false;
  }
  // W1-T5351: a task whose `files:` touches .github/workflows/ cannot be pushed by the fleet App
  // (no `workflows` permission, by operator decision). Not lifted by `releasedIds` — release
  // waives `verify: human`, not the missing permission. LIMIT: detection reads `files:` only, so a
  // task naming its workflow in prose alone (W1-T3720) is still offered until its `files:` says so.
  if (guard("guard_workflow_paths", () => workflowPaths(t).length > 0)) {
    opts.onOperatorBuildRouted?.(t);
    opts.onFiltered?.(t, "operator-build");
    return false;
  }
  if (opts.isIndependentFailureBlocked?.(t.id)) {
    opts.onFiltered?.(t, "blocked");
    return false;
  }
  // W1-T988: BEFORE the dependency walk, so a task that is not this daemon's is refused without
  // resolving deps. Exactly as inert as every other decline: it stays eligible for another daemon.
  if (guard("guard_foreign_repo", () => !taskTargetsRepo(t.repo, opts.targetRepo))) {
    opts.onFiltered?.(t, "foreign-repo");
    return false;
  }
  if (guard("guard_unmet_dependencies", () => unmetDependencies(plan, t, merged).length > 0)) {
    opts.onFiltered?.(t, "unmet-deps");
    return false;
  }
  if (!taskPreconditionHolds(t, opts)) return false;
  if (opts.isTerminalPreDispatchRefusalHeld?.(t)) {
    opts.onFiltered?.(t, "held-pre-dispatch-refusal");
    return false;
  }
  // INDETERMINATE (W1-T119) — checked BEFORE the breaker and the in-flight guard: an indeterminate
  // read says nothing about either, and dispatching risks re-running merged work.
  if (opts.isIndeterminate?.(t.id)) {
    opts.onIndeterminate?.(t);
    return false;
  }
  // PER-TASK DISPATCH CIRCUIT BREAKER (P29(ii)) — checked BEFORE the in-flight guard below: a
  // tripped task halts whatever its latest PR's state happens to be.
  if (opts.isCircuitTripped?.(t.id)) {
    opts.onCircuitBreak?.(t);
    return false;
  }
  // LIFETIME DISPATCH CAP (W1-T271) — checked alongside the streak breaker, never in its place: a
  // task that merges a genuine no-op each time resets the streak count and trips nothing else.
  if (opts.isLifetimeCapExceeded?.(t.id)) {
    opts.onLifetimeCapExceeded?.(t);
    opts.onLifetimePressure?.(t);
    // W1-T4025: the lifetime count is now a sensor. Repeated work is routed through the existing
    // judge/proposal flow after selection; it is never a terminal dispatch refusal.
  }
  const openPrNumber = opts.isOpenPr?.(t.id);
  if (openPrNumber !== undefined) {
    // W1-T177: CONFIRM the cached in-flight snapshot with a fresh read before skipping — a stale
    // OPEN wrongly blocks a runnable task (the #388 fixture: `dispatch.skipped reason='open-pr'`
    // more than six minutes after that PR had merged).
    const liveState = opts.readLiveState?.(t.id, openPrNumber);
    if (liveState !== undefined && liveState !== "OPEN") {
      opts.onStoodDown?.(t, openPrNumber, liveState);
      // W1-T1035: THE STALE-CREDIT DISCRIMINATION. A MERGED state alone cannot say whether this merge
      // credits `t` (exclude) or not (the W1-T177 case, stay admitted) — only
      // `opts.isLiveMergeCredited` tells them apart. Checked only for MERGED: a CLOSED PR credits nobody.
      if (liveState === "MERGED" && opts.isLiveMergeCredited?.(t.id, openPrNumber)) {
        opts.onStaleCreditExcluded?.(t, openPrNumber, liveState);
        // EXCLUDED, NOT ADMITTED: the live merge already finishes this task. Returning false also
        // keeps it out of `eligible`, so it can never become another candidate's `blocked_by`.
        return false;
      }
    } else {
      opts.onSkip?.(t, openPrNumber);
      return false; // IN-FLIGHT (or unreadable — fail OPEN) — never a duplicate fresh build.
    }
  }
  // W1-T534: the STALE-ABSENT window `isOpenPr` structurally cannot see. Checked LAST, so a task
  // already confirmed in-flight is decided by the richer check first — this only ever adds refusals.
  if (opts.hasPushedRunBranch?.(t.id)) {
    opts.onSkipRunBranch?.(t);
    // W1-T1205: ALSO the named DispatchFilterReason. `onSkipRunBranch` alone left this exclusion
    // reachable only through a ledger row, invisible to any reader that consults the tally.
    opts.onFiltered?.(t, "run-branch-already-pushed");
    return false; // A run branch for this id is already on origin — never a duplicate fresh build.
  }
  return true;
}

function taskPreconditionHolds(task: Task, opts: NextRunnableOpts): boolean {
  const unmet = unmetTaskPrecondition(task, opts);
  if (!unmet) return true;
  opts.onPreconditionUnmet?.(task, unmet);
  opts.onFiltered?.(task, "blocked");
  return false;
}

/** W1-T171/W1-T172: up to `limit` candidates through {@link isDispatchEligible}; nonpositive yields [].
 *  {@link packDisjointFirst} (W1-T476) packs {@link dispatchOrder} without truncating disjoint work.
 *  Admission stays in dispatch-overlap.ts; selection consults its same overlap predicate. */
export function runnableCandidates(plan: Plan, isMerged: MergedSet, limit: number, opts: NextRunnableOpts = {}): Task[] {
  if (limit <= 0) return [];
  const inFlight = opts.inFlight ?? [];
  const { ordered, closed } = dispatchEligibleCandidates(plan, isMerged, opts);
  const expedite = applyExpediteLane(ordered, limit, inFlight, opts, closed);
  const observedByTask = opts.observedByTask ?? NO_OBSERVED_SCOPE;
  // W1-T16030: origin/main's pack at the same lane budget, so every queued pick is unchanged; an eligible closed
  // record keeps the lane and the overlap it held there, through the caller's partition, and is withheld from dispatch.
  const packed = packDisjointFirst(expedite.ordered, limit, observedByTask, inFlight, opts);
  const collected = packed.filter((t) => !closed.has(t.id));
  const withheld = withholdClosedPicks(packed, closed, inFlight, observedByTask);
  // W1-T16812 (operator ruling 2026-12-12): W1-T16030's picks stand whenever any is left. When a closed record's slot
  // is all that left the pass empty, the order is packed again with its closed records removed.
  const picks = withheld.length === 0 && collected.length < packed.length
    ? packWithoutClosed(ordered, closed, limit, observedByTask, inFlight, opts) : withheld;
  const observed = [...collected, ...picks.filter((t) => !collected.includes(t))];
  // W1-T2397: observe, then dispatch anyway — the same placement `nextRunnable` uses, one level over,
  // so it cannot alter the batch. This is the DAEMON's selector: `runDaemon` calls this one.
  for (const t of observed) observeOpenSibling(t, opts);
  const lane = expedite.lane;
  if (lane !== undefined) {
    for (const t of observed) {
      const reason = expediteReason(t);
      if (reason !== undefined) opts.onExpedited?.(t, { reason, ...lane });
    }
  }
  return picks;
}

/** W1-T16812: the pass over the eligible order less its closed records (expedite lane, then pack), when one of them
 *  could start now (disjoint from every in-flight task), else []. So a closed record holds no expedite admission here
 *  either. The first pass already wrote the rows: the yield callback is not called again, and only the backfill
 *  estimates reach the pack. */
function packWithoutClosed(
  ordered: readonly Task[], closed: ReadonlySet<string>, limit: number, observedByTask: ObservedScopeByTask,
  inFlight: readonly Task[], opts: NextRunnableOpts,
): Task[] {
  const inFlightIds = new Set(inFlight.map((t) => t.id));
  const open = ordered.filter((t) => !closed.has(t.id));
  if (!open.some((t) => !inFlightIds.has(t.id) && isDisjointFromEvery(inFlight, t, observedByTask))) return [];
  const expedite = applyExpediteLane(open, limit, inFlight, { ...opts, onExpediteYielded: undefined }, closed);
  return packDisjointFirst(expedite.ordered, limit, observedByTask, inFlight, { priorityBackfill: opts.priorityBackfill });
}

/** W1-T16030: the picks a caller may partition once the eligible closed records are withheld. `picks` is origin/main's
 *  pick list, closed records included, in the order the caller partitions it after `inFlight` (`runDrainLanes`
 *  partitions the picks alone; the daemon's tick and lane refill put the `inFlight` it passed first). A closed record
 *  that partition would have placed still holds its files: a queued pick origin/main deferred is withheld when no
 *  placement that stays, ahead of it, would still defer it. The caller's partition of the result then places exactly
 *  origin/main's placements less the closed records, and every other pick it keeps stays deferred. */
function withholdClosedPicks(
  picks: readonly Task[], closed: ReadonlySet<string>, inFlight: readonly Task[], observedByTask: ObservedScopeByTask,
): Task[] {
  if (!picks.some((t) => closed.has(t.id))) return [...picks];
  const order = [...inFlight, ...picks];
  const placedOnMain = new Set(partitionByFileOverlap(order, observedByTask).dispatch);
  const staying: Task[] = [];
  const kept: Task[] = [];
  order.forEach((t, index) => {
    const isPick = index >= inFlight.length;
    if (isPick && closed.has(t.id)) return;
    if (placedOnMain.has(t)) {
      staying.push(t);
      if (isPick) kept.push(t);
    } else if (isPick && !isDisjointFromEvery(staying, t, observedByTask)) {
      kept.push(t);
    }
  });
  return kept;
}

/** The dispatcher's exact eligibility pass, before its disjoint lane packing. A read-only
 *  frontier needs membership for every task, not an N-lane pack of all N candidates.
 *  `closed` (W1-T16030) names the eligible records whose status is closed with no merged credit: they stay in
 *  `ordered` exactly where origin/main put them, and every caller withholds them from dispatch. */
function dispatchEligibleCandidates(plan: Plan, isMerged: MergedSet, opts: NextRunnableOpts, headOnly = false):
  { ordered: Task[]; closed: ReadonlySet<string> } {
  opts.beginSelectionPass?.();
  // W1-T10028: eligibility is walked ONCE (its callbacks write rows and tallies, and the live read is not free),
  // in the pre-pass order; the fan-out slots are then dealt over the eligible set only and that set is re-sorted.
  // A head-only caller stops at the first eligible task when there are no fan-out slots to redeal (the
  // pre-existing early exit, which keeps later tasks' callbacks silent) and nobody observes the full order.
  const stopAtFirst = headOnly && stridePassInputs(opts.dispatchValueContext) === undefined && opts.onEligibleOrdered === undefined &&
    opts.machineShare === undefined;
  const eligible: Task[] = [];
  const closed = new Set<string>();
  for (const t of dispatchOrder(plan.tasks, opts.dispatchValueContext, opts.resumableTaskIds)) {
    if (opts.expeditesOnly && declaredExpediteReason(t) === "") continue;
    if (isDispatchEligible(plan, t, isMerged, opts)) {
      eligible.push(t);
      // Eligible means no merged credit, so a closed status here is W1-T16030's uncredited closed record.
      if (hasClosedRecordStatus(t)) closed.add(t.id);
      else if (stopAtFirst) break;
    }
  }
  const context = redealFanoutOver(opts.dispatchValueContext, new Set(eligible.map((t) => t.id)));
  const ordered = applyMachineShare(dispatchOrder(eligible, context, opts.resumableTaskIds), opts, closed);
  opts.onEligibleOrdered?.(ordered, context);
  return { ordered, closed };
}

/** Every eligible id through the SAME predicate and filter callbacks as the dispatcher, without
 *  disjoint packing. This is membership only: never use it to choose a dispatch lane or infer
 *  that two tasks are safe to run together. */
export function runnableCandidateIds(plan: Plan, isMerged: MergedSet, opts: NextRunnableOpts = {}): ReadonlySet<string> {
  const { ordered, closed } = dispatchEligibleCandidates(plan, isMerged, opts);
  return new Set(ordered.filter((task) => !closed.has(task.id)).map((task) => task.id));
}

/** W1-T476: fill up to `limit` slots, preferring the first remaining candidate disjoint from
 *  collected and `inFlight` tasks (W1-T8502), using the real `partitionByFileOverlap`.
 *  Never collect an in-flight id. Fall back to dispatchOrder when none is disjoint.
 *  INVARIANTS: first-match determinism; with no pairwise-disjoint candidates, plain truncation
 *  is preserved byte-for-byte. Never reorder what the pack cannot improve. */
// Why: the measured 1/1/1 admissions plain truncation produced at lanes 2/3/4 — docs/forensics/drain.md.
function packDisjointFirst(
  eligible: readonly Task[], limit: number, observedByTask: ObservedScopeByTask, inFlight: readonly Task[],
  reserve: PriorityReserveOpts = {},
): Task[] {
  const collected: Task[] = [];
  const inFlightIds = new Set(inFlight.map((t) => t.id));
  const remaining = eligible.filter((t) => !inFlightIds.has(t.id));
  const released = new Set<string>();
  while (collected.length < limit && remaining.length > 0) {
    const occupied = [...inFlight, ...collected];
    // W1-T8514: a candidate skipped for overlap holds its files against STRICTLY lower-priority candidates.
    const waiting: Task[] = [];
    let pickIndex = -1;
    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      // Only a candidate that could START now is deferred: one an occupied lane or collected pick already blocks
      // cannot take the file, so it stays in the pack for the partition to serialize (W1-T8502's row).
      const startable = isDisjointFromEvery(occupied, candidate, observedByTask);
      const held = startable ? waiting.find((w) => lowerPriority(candidate, w) && overlapPaths(w, candidate, observedByTask).length > 0) : undefined;
      if (held && !released.has(`${candidate.id}|${held.id}`)) {
        const holders = occupied.filter((h) => !isDisjointFromEvery([h], held, observedByTask));
        const verdict = backfillVerdict(candidate, holders, reserve.priorityBackfill);
        if (verdict.release) {
          released.add(`${candidate.id}|${held.id}`);
          reserve.onPriorityReservationReleased?.({ task: candidate, waiting: held, reason: verdict.release });
        } else {
          reserve.onDeferredForPriority?.({
            task: candidate, waiting: held, holders: holders.map((h) => h.id),
            paths: overlapPaths(held, candidate, observedByTask),
            ...(verdict.durationMs !== undefined ? { expectedDurationMs: verdict.durationMs } : {}),
            ...(verdict.startMs !== undefined ? { expectedStartMs: verdict.startMs } : {}),
          });
          // Out of `remaining` for good: neither a later slot nor the fallback below can place it.
          remaining.splice(i, 1);
          i--;
          continue;
        }
      }
      if (isDisjointFromEvery(occupied, candidate, observedByTask)) { pickIndex = i; break; }
      waiting.push(candidate);
    }
    if (remaining.length === 0) break;
    if (pickIndex === -1) pickIndex = 0; // no disjoint candidate remains — fall back to dispatchOrder position
    collected.push(remaining[pickIndex]);
    remaining.splice(pickIndex, 1);
  }
  if (reserve.onPassedOver) {
    const positions = new Map(eligible.map((task, index) => [task.id, index]));
    for (const task of remaining) {
      const passedFor = collected.filter((pick) => positions.get(pick.id)! > positions.get(task.id)!).map((pick) => pick.id);
      if (passedFor.length === 0) continue;
      const holders = [...collected, ...inFlight].flatMap((holder) => {
        const overlap = partitionByFileOverlap([holder, task], observedByTask).serialized[0];
        return overlap ? [{ task: holder.id, paths: overlap.paths }] : [];
      });
      try {
        reserve.onPassedOver(task, { passedFor, holders });
      } catch (error) {
        // An observer failure cannot change admission; its error is deliberately ignored (W1-T8771).
        void error;
      }
    }
  }
  return collected;
}

export type PassedOverDetail = { passedFor: string[]; holders: { task: string; paths: string[] }[] };

/** Holder order and path order do not change the state; the changing passed-for set is not state. */
export function passedOverStateKey(detail: PassedOverDetail): string {
  return JSON.stringify(detail.holders.map((holder) => ({ task: holder.task, paths: [...holder.paths].sort() }))
    .sort((a, b) => a.task.localeCompare(b.task)));
}

interface PriorityReserveOpts {
  priorityBackfill?: PriorityBackfillEstimates;
  onDeferredForPriority?: (deferral: PriorityDeferral) => void;
  onPriorityReservationReleased?: (release: PriorityReservationRelease) => void;
  onPassedOver?: NextRunnableOpts["onPassedOver"];
}

/** `compareDispatch`'s priority order: an absent priority is the lowest. Strict. */
function lowerPriority(candidate: Task, waiting: Task): boolean {
  return (candidate.priority ?? Number.POSITIVE_INFINITY) > (waiting.priority ?? Number.POSITIVE_INFINITY);
}

/** The paths on which the two tasks' EFFECTIVE scopes collide, from the real partition. */
function overlapPaths(a: Task, b: Task, observedByTask: ObservedScopeByTask): string[] {
  return partitionByFileOverlap([a, b], observedByTask).serialized[0]?.paths ?? [];
}

const mean = (xs: readonly number[]): number => xs.reduce((sum, x) => sum + x, 0) / xs.length;

/** EASY backfill (W1-T8514): the deferred candidate may start when it is expected to finish STRICTLY before the
 *  waiting candidate could start anyway. The waiting start is the latest expected remaining run among the
 *  holders (mean residual life of the measured runs still longer than the holder's elapsed time; a holder not
 *  yet started has elapsed 0). A holder that has outrun every measured run makes that start unpredictable, so
 *  the reservation releases. With no measurement the reservation holds: declared priority wins. */
function backfillVerdict(
  candidate: Task, holders: readonly Task[], est: PriorityBackfillEstimates | undefined,
): { release?: PriorityReservationRelease["reason"]; durationMs?: number; startMs?: number } {
  if (!est || holders.length === 0) return {};
  const fleet = est.fleetRunLengthsMs();
  const own = est.runLengthsMs(candidate.id);
  const durationMs = own.length > 0 ? mean(own) : fleet.length > 0 ? mean(fleet) : undefined;
  const withDuration = durationMs !== undefined ? { durationMs } : {};
  let startMs: number | undefined;
  for (const h of holders) {
    const hOwn = est.runLengthsMs(h.id);
    const elapsed = est.elapsedMs(h.id) ?? 0;
    const longer = (xs: readonly number[]): number[] => xs.filter((x) => x > elapsed);
    const basis = longer(hOwn).length > 0 ? longer(hOwn) : longer(fleet);
    if (basis.length === 0) {
      if (hOwn.length === 0 && fleet.length === 0) return withDuration; // nothing measured: the reservation holds
      return { release: "holder_outran_history", ...withDuration };
    }
    const left = mean(basis) - elapsed;
    startMs = startMs === undefined ? left : Math.max(startMs, left);
  }
  if (durationMs !== undefined && startMs !== undefined && durationMs < startMs) {
    return { release: "finishes_before_waiting_start", durationMs, startMs };
  }
  return { ...withDuration, ...(startMs !== undefined ? { startMs } : {}) };
}

/** W1-T2286: pairwise effective-scope checks (declared + observed) via `partitionByFileOverlap`.
 *  Undeclared scope cannot pass a nonempty collection. Use the downstream partition's same
 *  `observedByTask` map; see {@link runnableCandidates}. */
function isDisjointFromEvery(collected: readonly Task[], candidate: Task, observedByTask: ObservedScopeByTask): boolean {
  return collected.every((c) => partitionByFileOverlap([c, candidate], observedByTask).dispatch.length === 2);
}

/** Reason a drain stopped — every terminal state is one of these. */
export type StopReason =
  | "until_reached"
  | "max_reached"
  | "no_runnable"
  | "blocked"
  | "headroom_exhausted"
  | "stopped"
  | "paused"
  | "error"
  /** W1-T172: the queue governor's WIP ceiling left ZERO lane headroom this tick. Runnable work may
   *  exist — distinct from `no_runnable`. Only reachable via {@link runDrainLanes}. */
  | "wip_deferred"
  /** W1-T290: `/usage` was unreadable on more than {@link UNREADABLE_DEGRADED_LIMIT} CONSECUTIVE
   *  ticks. Distinct from `headroom_exhausted`, which is a confirmed at/near-limit reading. */
  | "headroom_degraded"
  /** W1-T317: the DAILY COST CEILING (`checkCostGovernor`, sweep.ts) reports the day's spend at/over
   *  `policy.dailyCostCeilingUsd`. Drainage is unaffected; a later pass re-derives and resumes. */
  | "cost_governor_deferred"
  /** W1-T321 (the W1-T121 23-open-PR incident): the open-PR count is at/over `policy.wipLimit`.
   *  Distinct from `laneDispatchBudget`, which only SIZES a still-open pass rather than stopping it. */
  | "queue_governor_deferred"
  /** W1-T5404: host `MemAvailable` is below `policy.memoryFloorMib`. The single-lane loop returns it
   *  from its pass-level read; {@link runDrainLanes} when the memory gate held every lane (W1-T5482). */
  | "memory_governor_deferred"
  /** A quiet-hours hold stopped a single-lane pass or refused every lane at admission (W1-T5657). */
  | "quiet_hours_deferred"
  /** Opt-in heavy READY reservation held NEW implement admission, including an unreadable observation. */
  | "new_build_deferred";

export interface DrainOpts {
  until?: string;
  max?: number;
  /** ≥ this % on any window ⇒ headroom_exhausted (default HEADROOM_LIMIT_PCT). */
  headroomLimitPct?: number;
  /** W1-T140: dispatch only these ids, in this order, instead of {@link nextRunnable}'s DAG scan.
   *  Build with {@link applyCuratedSelection} to keep `max` consistent with `depth`. */
  curated?: string[];
  /** W1-T172 PARALLEL DISPATCH — concurrent lanes per pass (`SweepPolicy.dispatchLanes`, one
   *  threshold home). Omitted or <= 1 runs {@link runDrain}'s single-task loop byte-for-byte. */
  laneCount?: number;
  /** W1-T172/W1-T121: multi-lane ceiling from `SweepPolicy.wipLimit`.
   *  Never exceed `min(laneCount, wipLimit - open count)`; unused on the single-lane path. */
  wipLimit?: number;
  /** Open-PR build backoff policy (`SweepPolicy.buildBackoff`); with `DrainDeps.boardOpenPrCount`
   *  it lowers the multi-lane budget as the open board grows. */
  buildBackoff?: OpenPrBuildBackoffPolicy;
  /** W1-T290: default true, matching `DaemonOpts.headroomEnabled` / `resolveHeadroomEnabled`
   *  (operator fb-1784894405468-a4153e). Gates only unreadable-degraded stops;
   *  at/near-limit stops remain unconditional in both loops. */
  headroomEnabled?: boolean;
  /** W1-T290: CONSECUTIVE unreadable `/usage` reads tolerated before `headroom_degraded` (default
   *  {@link UNREADABLE_DEGRADED_LIMIT}, shared with the daemon). One good read resets the count. */
  unreadableDegradedLimit?: number;
}

/** A curated selection from the drain preview panel (W1-T140 limb 2): an ordered subset of the
 *  would-drain queue, plus how many of them to dispatch this drain (the panel's depth control). */
export interface CuratedSelection {
  /** Ordered subset of task ids — EXACTLY this order; ids not listed here never dispatch. */
  taskIds: string[];
  /** How many of `taskIds`, from the front, this drain should actually attempt. */
  depth: number;
}

/** Fold a {@link CuratedSelection} into {@link DrainOpts}: `curated` becomes `taskIds` truncated to
 *  `depth`, and `max` is capped to match so `max_reached` fires exactly at the curated boundary. */
export function applyCuratedSelection(opts: DrainOpts, selection: CuratedSelection): DrainOpts {
  const curated = selection.taskIds.slice(0, Math.max(0, selection.depth));
  const max = opts.max !== undefined ? Math.min(opts.max, curated.length) : curated.length;
  return { ...opts, curated, max };
}

/** W1-T253: finite fallback matching `plan/policy.yaml`'s `drain.max`. Keep literal: daemon.ts
 *  imports this module and requires no filesystem I/O (Rule 16). CLI entries inject policy instead.
 *  Falsifier: test/policy-consumers.test.ts. */
export const DEFAULT_MAX = 10;

export interface DrainSummary {
  attempted: string[];
  merged: string[];
  /** Non-merged, non-halting tasks ({@link NON_HALTING_VERDICTS}). Keep separate from `merged`:
   *  continued work cannot satisfy dependents before landing. Readers treat absent as empty. */
  continued?: Array<{ taskId: string; verdict: string; prUrl?: string }>;
  stopReason: StopReason;
  /** Human detail: the blocked task + verdict, the reset time, the error, etc. */
  stopDetail?: string;
  /** Caller-only non-enumerable fatal reason for classification, including falsy throws. */
  error?: unknown;
  /** W1-T119: final selection's indeterminate gateway reads, reset each pass. With `no_runnable`,
   *  zero means empty frontier; nonzero means unreadable. Observation for `drainCommand` only. */
  indeterminateDeclines?: number;
  costUsd: number;
  resumeCommand: string;
}

/** worker.ts's `WorktreeNodeModulesRefusedError`, duck-typed on its name and `blocked_toolchain` tag so this module never
 *  imports worker.ts as a value (W1-T4193). */
export function isWorktreeNodeModulesRefusal(err: unknown): err is { reasonClass: "blocked_toolchain"; message: string } {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "WorktreeNodeModulesRefusedError" &&
    (err as { reasonClass?: unknown }).reasonClass === "blocked_toolchain"
  );
}

/** W1-T5344 — which kind of per-task DELIVERY failure ended a lane. */
export type LaneDeliveryFailureClass =
  | "command_failed" | "pr_open_refused" | "push_credential_missing" | "spawn_output_overflow" | "spawn_no_pid" | "run_failed" | "run_child_lost";

/** W1-T5344 — a lane's rejection recognised as ONE TASK's delivery failure: its class and the
 *  first line of its message (the ledger carries no multi-line stderr). */
export interface LaneDeliveryFailure {
  failureClass: LaneDeliveryFailureClass;
  firstLine: string;
  /** W1-T11136: for an output overflow, the spawned file and its first argument, so the call can be found by name. */
  spawnFile?: string;
  spawnArg?: string;
}

/** A SPAWNED command's failure — `execFileSync`'s own message prefix. The daemon's
 *  `PER_TASK_FAILURE_RE` is this shape behind the `${taskId}: ` the summary adds; the W1-T5344
 *  suite pins that the two agree. Anchored, case-sensitive and space-terminated on purpose. */
export const SPAWNED_COMMAND_FAILED_RE = /^Command failed: /;

/** A dead CREDENTIAL is the fleet's failure, not the task's: every lane would hit it next, so it
 *  keeps today's fatal path (test/daemon.test.ts "W1-T3165 ... auth refusals ... remain fatal"). */
/** W1-T11136: worker-containment.ts's spawnDetachedGroup throw when spawn returned no pid. Anchored, as above. */
export const SPAWN_NO_PID_RE = /^spawnDetachedGroup: child process has no pid /;

/** W1-T11136: Node's own overflow shape (spawnSync, and execFileSync rethrowing it): code ENOBUFS, syscall `spawnSync <file>`. */
function spawnOutputOverflow(err: unknown): LaneDeliveryFailure | undefined {
  if (!(err instanceof Error)) return undefined;
  const { code, syscall, path, spawnargs } = err as { code?: unknown; syscall?: unknown; path?: unknown; spawnargs?: unknown };
  if (code !== "ENOBUFS" || typeof syscall !== "string" || !syscall.startsWith("spawnSync")) return undefined;
  const spawnFile = typeof path === "string" ? path : syscall.slice("spawnSync ".length);
  const first = Array.isArray(spawnargs) && spawnargs.length > 0 ? String(spawnargs[0]).slice(0, 120) : undefined;
  const named = first === undefined ? spawnFile : `${spawnFile} ${first}`;
  return {
    failureClass: "spawn_output_overflow",
    firstLine: firstLineOf(`${firstLineOf(err.message)} — overflowed: ${named}`),
    spawnFile,
    ...(first === undefined ? {} : { spawnArg: first }),
  };
}

export const CREDENTIAL_REFUSAL_RE = /Bad credentials|HTTP 401|Authentication failed|could not read Username|Permission denied \(publickey\)/i;

/** W1-T5344: end only the failed lane for `Command failed: ` or `PrOpenRefusedError`;
 *  W1-T11136 adds a spawn output overflow and a pid-less spawnDetachedGroup.
 *  Repeated delivery-refusal crashes previously restarted the daemon on the same task.
 *  Match PR refusals by name/tag, not prose; importing pr-open.ts creates a
 *  daemon → drain → pr-open → self-sync → daemon cycle (cf. {@link isWorktreeNodeModulesRefusal}).
 *  W1-T18038 adds any error of a run that recorded its own failed ending: that task failed, not the scheduler.
 *  W1-T18443 adds a lost run child, matched by name for the same import cycle: its process is gone, the scheduler's is not.
 *  Other in-process defects (W1-T2546 criterion 3), non-Errors and {@link CREDENTIAL_REFUSAL_RE} stay fatal.
 *  Callers check transient/spawn-infra/read-failure backoffs first. Shared with daemon settlement. */
export function laneDeliveryFailure(err: unknown): LaneDeliveryFailure | undefined {
  if (isPrOpenRefusal(err)) return { failureClass: "pr_open_refused", firstLine: firstLineOf(err.message) };
  if (err instanceof Error && err.name === "RunChildLostError") return { failureClass: "run_child_lost", firstLine: firstLineOf(err.message) };
  const overflow = spawnOutputOverflow(err);
  if (overflow) return overflow;
  if (err instanceof Error && SPAWN_NO_PID_RE.test(err.message)) return { failureClass: "spawn_no_pid", firstLine: firstLineOf(err.message) };
  const spawned = err instanceof Error && SPAWNED_COMMAND_FAILED_RE.test(err.message);
  // `blocked_toolchain` is every lane's failure, not this task's: the daemon backs off on it and a drain stops.
  const runFailed = runEndedBy(err) && (err as { reasonClass?: unknown }).reasonClass !== "blocked_toolchain";
  if (!(err instanceof Error) || !(spawned || runFailed)) return undefined;
  const stderr = (err as { stderr?: unknown }).stderr;
  if (CREDENTIAL_REFUSAL_RE.test(`${err.message}\n${stderr == null ? "" : String(stderr)}`)) return undefined;
  return { failureClass: spawned ? "command_failed" : "run_failed", firstLine: firstLineOf(err.message) };
}

/** W1-T9680 — a spawned command's failure whose text is a credential refusal ({@link CREDENTIAL_REFUSAL_RE}): its
 *  first line and its stderr, bounded. One lane's refusal is not yet the fleet's — the daemon probes before it stops. */
export function laneCredentialRefusal(err: unknown): { firstLine: string; stderr: string } | undefined {
  if (!(err instanceof Error) || !SPAWNED_COMMAND_FAILED_RE.test(err.message)) return undefined;
  const raw = (err as { stderr?: unknown; stderrText?: unknown }).stderr ?? (err as { stderrText?: unknown }).stderrText;
  const stderr = raw == null || String(raw) === "" ? err.message.split("\n").slice(1).join("\n") : String(raw);
  if (!CREDENTIAL_REFUSAL_RE.test(`${err.message}\n${stderr}`)) return undefined;
  return { firstLine: firstLineOf(err.message), stderr: stderr.trim().slice(0, 500) };
}

function isPrOpenRefusal(err: unknown): err is Error {
  return (
    err instanceof Error &&
    err.name === "PrOpenRefusedError" &&
    typeof (err as { refusalClass?: unknown }).refusalClass === "string"
  );
}

/** The `drain.lane_failed` row both paths write; an overflow also names its spawned file and first argument. */
function laneFailedRow(task: string, delivery: LaneDeliveryFailure): Record<string, unknown> {
  return {
    task,
    class: delivery.failureClass,
    error: delivery.firstLine,
    ...(delivery.spawnFile === undefined ? {} : { spawn_file: delivery.spawnFile }),
    ...(delivery.spawnArg === undefined ? {} : { spawn_arg: delivery.spawnArg }),
  };
}

function firstLineOf(message: string): string {
  const line = message.split("\n", 1)[0] ?? "";
  return line.length <= 240 ? line : `${line.slice(0, 239)}…`;
}

/** Non-merged verdicts that keep the drain running without crediting completion:
 *  `blocked_ci`: pushed, PR open; `awaiting_merge`: armed/green, awaiting material merge;
 *  `handed_off`: PR opened, source-refresh yield, review/merge owned by the PR pipeline;
 *  `no_pr`: no advance, still protected by `unmetDependencies`;
 *  `blocked_illformed`: lint refusal before dispatch at zero cost; `task_already_merged`: done.
 *  INVARIANT: membership never credits work. Keep `continued` separate from `merged` and require
 *  the next projection's material merge evidence for dependents, including awaiting/handoff cases.
 *  status.ts's `isDispatchBreakerTripped` / `isLifetimeDispatchCapExceeded` bound re-dispatch;
 *  `excludeIds` prevents re-offering continued tasks within a pass. */
// Why: the verdicts argued one by one, the reversal on `no_pr`, and the measured surrendered
// budgets (W1-T388, W1-T392, W1-T393, W1-T24) — docs/forensics/drain.md.
export const NON_HALTING_VERDICTS: ReadonlySet<string> = new Set([
  "awaiting_merge",
  "handed_off",
  "blocked_ci",
  "no_pr",
  "blocked_illformed",
  "task_already_merged",
]);

/** Shared halt rule: merged never halts; otherwise only {@link NON_HALTING_VERDICTS} continue.
 *  One predicate prevents hidden behavior changes when lane count changes. */
export function haltsDrain(result: { merged: boolean; verdict: string }): boolean {
  if (result.merged) return false;
  return !NON_HALTING_VERDICTS.has(result.verdict);
}

/** Distinguish empty from unreadable frontier in `no_runnable` detail; always return a sentence.
 *  Count, not share: loops wire no `onFiltered` denominator, nor does {@link DispatchFilterReason}
 *  supply an indeterminate bucket. No overlap arm: the lanes loop's third `no_runnable` is
 *  unreachable with nonempty candidates, so overlap would misdiagnose a healthy state. */
export function noRunnableDetail(counts: { indeterminate: number }): string {
  if (counts.indeterminate > 0) {
    return `${counts.indeterminate} candidate(s) declined as INDETERMINATE: the frontier could not be READ (the GitHub gateway did not answer), so this is not evidence of an empty queue`;
  }
  return "frontier read cleanly: 0 candidates declined as indeterminate, so the queue is genuinely empty";
}

/** Shared `headroom_degraded` detail for both loops. TRAP: `readUsageSnapshot` returns undefined
 *  for both spawn and parse failures (`UsageProbeFailureStage`); naming either here misdiagnoses.
 *  Point to `usage.probe_failed`, durably written by run-task.ts's `ledgerUsageProbeFailure`.
 *  FALSIFIER: test/headroom-degraded-message.test.ts. */
export function headroomDegradedDetail(consecutive: number, limit: number): string {
  return (
    `usage probe failed ${consecutive}x consecutively (limit ${limit}) — ` +
    `see the usage.probe_failed ledger rows for the stage (spawn or parse) and the reason`
  );
}

/** The ordered plan of what a drain WOULD run (for `--dry-run`), assuming each task merges: the
 *  merge set is simulated forward so sequencing and deps are honoured. Runs nothing. */
export function plannedSequence(plan: Plan, isMerged: MergedSet, opts: DrainOpts = {}): string[] {
  const max = opts.max ?? DEFAULT_MAX;
  const done = new Set<string>();
  const sim: MergedSet = (id) => done.has(id) || isMerged(id);
  const seq: string[] = [];
  while (seq.length < max) {
    if (opts.until && sim(opts.until)) break; // --until target already satisfied
    const next = nextRunnable(plan, sim);
    if (!next) break;
    seq.push(next.id);
    done.add(next.id); // assume it merges, to expose the NEXT runnable
    if (opts.until && next.id === opts.until) break;
  }
  return seq;
}

/** One dependency edge in a task card's graph, rendered for the curation panel. */
export interface DependencyEdge {
  id: string;
  title: string;
}

/** One task in the drain PREVIEW (W1-T140 limb 1): the would-drain queue as a task card.
 *  `description` reuses {@link Task.note}, because `plan/tasks.yaml`'s per-task `rationale:` is
 *  Architect-only narrative that `loadPlanFromYaml` deliberately never parses onto `Task`. */
export interface DrainPreviewCard {
  id: string;
  title: string;
  description: string;
  /** Incoming edges — this task's own `depends_on`. */
  dependsOn: DependencyEdge[];
  /** Outgoing edges — tasks that DIRECTLY declare this task as a dependency. Direct, not transitive:
   *  a card's dependents are the immediate next hop, matching `dependsOn`'s own direct-edge shape. */
  dependents: DependencyEdge[];
}

/** The would-drain queue as ordered task cards (W1-T140 limb 1): {@link plannedSequence}'s ids, each
 *  resolved to a card the curation panel can render without a second query, in that same order. */
export function buildDrainPreview(plan: Plan, isMerged: MergedSet, opts: DrainOpts = {}): DrainPreviewCard[] {
  const seq = plannedSequence(plan, isMerged, opts);

  // Direct reverse edges (taskId -> the ids that declare it as a dependency), built once over the
  // whole plan. Mirrors plan.ts's `transitiveDependents` reverse map but stays one hop deep.
  const reverse = new Map<string, string[]>();
  for (const t of plan.tasks) {
    for (const dep of t.depends_on) {
      const list = reverse.get(dep);
      if (list) list.push(t.id);
      else reverse.set(dep, [t.id]);
    }
  }
  const edge = (id: string): DependencyEdge => ({ id, title: plan.byId.get(id)?.title ?? id });

  return seq.map((id) => {
    const t = plan.byId.get(id) as Task; // plannedSequence only ever emits ids nextRunnable found in plan.byId
    return {
      id: t.id,
      title: t.title,
      description: t.note ?? "",
      dependsOn: t.depends_on.map(edge),
      dependents: (reverse.get(t.id) ?? []).map(edge),
    };
  });
}

/** The next task to dispatch from a CURATED selection (W1-T140), in the caller's exact order: the
 *  first id not yet attempted, not merged, and not in flight (the same skip semantics as {@link
 *  nextRunnable}). An unknown id is skipped rather than thrown — curation is validated at its edge. */
function nextCurated(
  plan: Plan,
  curated: readonly string[],
  attempted: readonly string[],
  isMerged: MergedSet,
  opts: NextRunnableOpts,
): Task | undefined {
  opts.beginSelectionPass?.();
  const done = new Set(attempted);
  for (const id of curated) {
    if (done.has(id)) continue;
    if (isMerged(id)) continue;
    const t = plan.byId.get(id);
    if (!t) continue;
    if (hasClosedRecordStatus(t)) {
      opts.onFiltered?.(t, "status-done-without-credit");
      continue;
    }
    if (curatedTaskSelectable(t, opts)) return t;
  }
  return undefined;
}

/** The ONE copy of the curated per-task skip rules (W1-T140), after the caller's own attempted /
 *  merged / unknown-id checks: failure block, precondition, indeterminate read, circuit breaker,
 *  open-PR in-flight guard and the pushed-run-branch backstop. Shared by {@link nextCurated}
 *  (single lane) and {@link curatedCandidates} (lanes) so the two paths cannot drift. */
function curatedTaskSelectable(t: Task, opts: NextRunnableOpts): boolean {
  if (opts.expeditesOnly && declaredExpediteReason(t) === "") return false;
  const id = t.id;
  if (opts.isIndependentFailureBlocked?.(id)) {
    opts.onFiltered?.(t, "blocked");
    return false;
  }
  if (!taskPreconditionHolds(t, opts)) return false;
  // Same indeterminate-read semantics as the natural path (W1-T119): a curation-panel selection
  // is still dispatch, and must not re-run work whose own GitHub read failed.
  if (opts.isIndeterminate?.(id)) {
    opts.onIndeterminate?.(t);
    return false;
  }
  // Same circuit-breaker semantics as the natural path (P29(ii)): a curation-panel selection
  // must not spin a tripped task any more than the DAG scan would.
  if (opts.isCircuitTripped?.(id)) {
    opts.onCircuitBreak?.(t);
    return false;
  }
  const openPrNumber = opts.isOpenPr?.(id);
  if (openPrNumber !== undefined) {
    // W1-T177: curated dispatch has the same fresh terminal-state confirmation as the natural
    // selector. Without this, a cached OPEN PR could hold a curated task after it closed.
    const liveState = opts.readLiveState?.(id, openPrNumber);
    if (liveState !== undefined && liveState !== "OPEN") {
      opts.onStoodDown?.(t, openPrNumber, liveState);
      if (liveState === "MERGED" && opts.isLiveMergeCredited?.(id, openPrNumber)) {
        opts.onStaleCreditExcluded?.(t, openPrNumber, liveState);
        return false;
      }
    } else {
      opts.onSkip?.(t, openPrNumber);
      return false; // IN-FLIGHT (or unreadable) — never a duplicate fresh build.
    }
  }
  // W1-T534: curated selection must also close the stale-absent window. A run branch can appear
  // after the projection snapshot, so the branch backstop is not optional here.
  if (opts.hasPushedRunBranch?.(id)) {
    opts.onSkipRunBranch?.(t);
    opts.onFiltered?.(t, "run-branch-already-pushed");
    return false;
  }
  return true;
}

/** W1-T12127: up to `limit` CURATED tasks for one multi-lane pass, in the caller's exact order.
 *  Same per-id skip rules as {@link nextCurated} (via {@link curatedTaskSelectable}), plus
 *  `opts.excludeIds` (ids this drain already continued past). An id outside `curated` is never
 *  returned: the natural DAG scan is not consulted at all. */
export function curatedCandidates(
  plan: Plan,
  curated: readonly string[],
  attempted: readonly string[],
  isMerged: MergedSet,
  limit: number,
  opts: NextRunnableOpts = {},
): Task[] {
  if (limit <= 0) return [];
  opts.beginSelectionPass?.();
  const done = new Set(attempted);
  const judged = new Map<string, Task | undefined>();
  // W1-T16030: `picked` is origin/main's curated pick list at the same budget, so a closed record origin/main would
  // have picked keeps its slot, and its files through runDrainLanes' partition; it is withheld, never dispatched.
  const { picked, closed } = scanCurated(plan, curated, done, isMerged, limit, opts, judged, false);
  const inFlight = opts.inFlight ?? [];
  const observedByTask = opts.observedByTask ?? NO_OBSERVED_SCOPE;
  const withheld = withholdClosedPicks(picked, closed, inFlight, observedByTask);
  if (withheld.length > 0 || closed.size === 0) return withheld;
  // W1-T16854: as runnableCandidates since W1-T16812, a pass a closed record's slot left empty picks again from the
  // curated order without its closed records, when one of those picks could start beside the in-flight work. The
  // second scan reuses the first's verdicts, and holds its own callbacks until it has a startable pick.
  const deferred = deferCallbacks(opts);
  const again = scanCurated(plan, curated, done, isMerged, limit, deferred.opts, judged, true).picked;
  const inFlightIds = new Set(inFlight.map((t) => t.id));
  if (!again.some((t) => !inFlightIds.has(t.id) && isDisjointFromEvery(inFlight, t, observedByTask))) return withheld;
  deferred.flush();
  return again;
}

/** One curated scan, up to `limit` picks in curated order. `judged` holds each id's verdict (the selectable task, or
 *  undefined) as the pass's first scan reached it; `skipClosed` is the second scan (W1-T16854), which reads those
 *  verdicts back instead of judging an id again, and never picks a closed record. */
function scanCurated(
  plan: Plan, curated: readonly string[], done: ReadonlySet<string>, isMerged: MergedSet, limit: number,
  opts: NextRunnableOpts, judged: Map<string, Task | undefined>, skipClosed: boolean,
): { picked: Task[]; closed: Set<string> } {
  const picked: Task[] = [];
  const closed = new Set<string>();
  for (const id of curated) {
    if (picked.length >= limit) break;
    if (done.has(id) || picked.some((t) => t.id === id)) continue;
    const t = skipClosed && judged.has(id) ? judged.get(id) : judgeCurated(plan, id, isMerged, opts);
    judged.set(id, t);
    if (!t) continue;
    if (hasClosedRecordStatus(t)) {
      if (skipClosed) continue;
      closed.add(id);
    }
    picked.push(t);
  }
  return { picked, closed };
}

/** The curated per-id verdict: the task when it may be picked, else undefined (merged, unknown, continued past this
 *  drain, or refused by {@link curatedTaskSelectable}). A closed record is named once, here. */
function judgeCurated(plan: Plan, id: string, isMerged: MergedSet, opts: NextRunnableOpts): Task | undefined {
  if (isMerged(id)) return undefined;
  const t = plan.byId.get(id);
  if (!t) return undefined;
  const closedRecord = hasClosedRecordStatus(t);
  if (closedRecord) opts.onFiltered?.(t, "status-done-without-credit");
  // A closed record is named once, above; origin/main's checks then answer for it quietly.
  const checks: NextRunnableOpts = closedRecord ? quietForClosedRecord(opts) : opts;
  if (checks.excludeIds?.has(id)) {
    checks.onFiltered?.(t, "continued-this-pass");
    return undefined;
  }
  return curatedTaskSelectable(t, checks) ? t : undefined;
}

/** W1-T16854: `opts` with every `on…` callback queued instead of called; `flush` makes the queued calls in order. */
function deferCallbacks(opts: NextRunnableOpts): { opts: NextRunnableOpts; flush: () => void } {
  const queued: Array<() => void> = [];
  const deferred: Record<string, unknown> = { ...opts };
  for (const [key, value] of Object.entries(opts)) {
    if (key.startsWith("on") && typeof value === "function") {
      deferred[key] = (...args: unknown[]) => { queued.push(() => { (value as (...a: unknown[]) => unknown)(...args); }); };
    }
  }
  return { opts: deferred as NextRunnableOpts, flush: () => { for (const call of queued) call(); } };
}

/** W1-T5719 — a live-state reader may be synchronous (CLI callers, tests) or return a promise (the
 *  daemon's async gh transport). */
export type LiveStateReader = (taskId: string, prNumber: number) => string | undefined | Promise<string | undefined>;

/** W1-T5719 — BACKSTOP: ceiling on ONE live-state read before the pass treats it as unknown. */
export const DEFAULT_LIVE_STATE_TIMEOUT_MS = 15_000;

/** W1-T5719 — the outcome of {@link prefetchLiveStates}: a synchronous lookup the (synchronous,
 *  pure) selectors consult, plus which reads were abandoned for taking too long. */
export interface PrefetchedLiveStates {
  read: (taskId: string, prNumber: number) => string | undefined;
  timedOut: ReadonlySet<string>;
}

/** W1-T5719: prefetch unmerged, open-PR candidates concurrently before synchronous selection.
 *  Per-candidate synchronous reads previously froze the loop; each async read now has `timeoutMs`.
 *  INVARIANT: timeout/rejection/throw yields undefined; `isDispatchEligible` skips unknown in-flight
 *  work, never dispatches it. Synchronous readers remain supported but cannot be interrupted. */
export async function prefetchLiveStates(
  plan: Plan,
  isMerged: MergedSet,
  isOpenPr: OpenPrCheck | undefined,
  readLiveState: LiveStateReader,
  timeoutMs: number = DEFAULT_LIVE_STATE_TIMEOUT_MS,
): Promise<PrefetchedLiveStates> {
  const states = new Map<string, string | undefined>();
  const timedOut = new Set<string>();
  const pending: Promise<void>[] = [];
  for (const t of plan.tasks) {
    const prNumber = isOpenPr?.(t.id);
    if (prNumber === undefined || isMerged(t.id)) continue;
    const key = `${t.id}#${prNumber}`;
    if (states.has(key)) continue;
    states.set(key, undefined); // unknown until proven otherwise
    pending.push(
      (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        });
        try {
          const outcome = await Promise.race([
            Promise.resolve().then(() => readLiveState(t.id, prNumber)),
            deadline,
          ]);
          if (outcome === "timeout") timedOut.add(t.id);
          else states.set(key, outcome);
        } catch (e) {
          void e; // a rejected or throwing read is an UNKNOWN one, as a failed read always was
        } finally {
          if (timer) clearTimeout(timer);
        }
      })(),
    );
  }
  await Promise.all(pending);
  return { read: (taskId, prNumber) => states.get(`${taskId}#${prNumber}`), timedOut };
}

/** Build the exact command to resume a drain from where it stopped. */
export function resumeCommand(opts: DrainOpts): string {
  const parts = ["rmd drain"];
  if (opts.until) parts.push(`--until ${opts.until}`);
  if (opts.max !== undefined) parts.push(`--max ${opts.max}`);
  return parts.join(" ");
}

/** Render the SUMMARY — "what happened while I was away", reconstructable at a glance. */
export function renderSummary(s: DrainSummary): string {
  return [
    "── drain summary ─────────────────────────────────────────",
    `attempted : ${s.attempted.length ? s.attempted.join(", ") : "(none)"}`,
    `merged    : ${s.merged.length ? s.merged.join(", ") : "(none)"}`,
    `stopped   : ${s.stopReason}${s.stopDetail ? ` — ${s.stopDetail}` : ""}`,
    `cost      : notional $${s.costUsd.toFixed(4)}`,
    `resume    : ${s.resumeCommand}`,
    "──────────────────────────────────────────────────────────",
  ].join("\n");
}

/** One classified outcome line in the post-drain rundown (W1-T141). */
export interface RundownLine {
  taskId: string;
  outcome: "merged" | "blocked" | "escalated";
  /** {@link DrainSummary.stopDetail} — set only when `outcome` is `"blocked"`. */
  detail?: string;
  /** The needs-human issue this task's block opened (escalate.ts) — set only when `outcome` is `"escalated"`. */
  escalation?: { issueUrl: string; class: string };
}

/** W1-T141: attempt-ordered rundown, the pull counterpart to digest.ts's push summary.
 *  Merged wins, then latest task-keyed `escalation.issue_opened` (as in ops.ts/digest.ts), else blocked.
 *  Without ledger lines, retain the merged/blocked split. */
export function buildRundown(summary: DrainSummary, ledgerLines: ReadonlyArray<Record<string, unknown>> = []): RundownLine[] {
  const merged = new Set(summary.merged);
  const escalationByTask = new Map<string, { issueUrl: string; class: string }>();
  for (const l of ledgerLines) {
    if (l.step === "escalation.issue_opened" && typeof l.task_id === "string" && typeof l.issue_url === "string") {
      escalationByTask.set(l.task_id, { issueUrl: l.issue_url, class: String(l.class ?? "?") });
    }
  }
  // Continued tasks carry their OWN detail: the drain's stopDetail may belong to a later task.
  const continuedByTask = new Map((summary.continued ?? []).map((c) => [c.taskId, c] as const));
  return summary.attempted.map((taskId): RundownLine => {
    if (merged.has(taskId)) return { taskId, outcome: "merged" };
    const escalation = escalationByTask.get(taskId);
    if (escalation) return { taskId, outcome: "escalated", escalation };
    const cont = continuedByTask.get(taskId);
    if (cont) {
      return { taskId, outcome: "blocked", detail: `${cont.verdict}${cont.prUrl ? ` (${cont.prUrl})` : ""} — drain continued` };
    }
    return { taskId, outcome: "blocked", detail: summary.stopDetail };
  });
}

/** Render a {@link RundownLine} array — "what happened, per task", one line each. */
export function renderRundown(lines: RundownLine[]): string {
  const body =
    lines.length === 0
      ? ["(no tasks attempted)"]
      : lines.map((l) => {
          if (l.outcome === "merged") return `merged     : ${l.taskId}`;
          if (l.outcome === "escalated") return `escalated  : ${l.taskId} — [${l.escalation!.class}] ${l.escalation!.issueUrl}`;
          return `blocked    : ${l.taskId}${l.detail ? ` — ${l.detail}` : ""}`;
        });
  return ["── post-drain rundown ────────────────────────────────────", ...body, "──────────────────────────────────────────────────────────"].join("\n");
}

/** Injectable dependencies — the real command wires GitHub/run-task/usage defaults. */
export interface DrainDeps extends TaskPreconditionOptions {
  beginSelectionPass?: NextRunnableOpts["beginSelectionPass"];
  /** W1-T3412: command-built calibration once per pass. Undefined is the safe historic order. */
  buildDispatchValueContext?: (plan: Plan, isMerged: MergedSet) => DispatchValueContext | undefined;
  /** Fresh merged predicate each call (re-derived from GitHub between iterations). */
  refreshMerged: () => MergedSet;
  /** W1-T3216: raw ledger lines for {@link resolveReleasedIds}; absent means no releases.
   *  Keep I/O in the caller (`drainCommand`), never add an `fs` import here. */
  readLedgerLines?: () => readonly string[];
  /** Async history read for the WIP expedited in-flight guard. */
  readExpeditePastWipHistory?: () => Promise<readonly string[]>;
  /** W1-T10348 — the operator releases kept in state/operator-releases.json, where rotation cannot shed
   *  them. A seam like `readLedgerLines`; absent, only the ledger's rows release. */
  readDurableReleases?: () => ReleaseEvidence;
  /** The in-flight guard (W1-T80): the OPEN PR number for a task, re-derived from the SAME
   *  projection `refreshMerged` just built, never a second GitHub read path. Optional. */
  isOpenPr?: OpenPrCheck;
  /** W1-T2675 — the credit-read-failed probe, resolved by the CALLER from the projection
   *  `refreshMerged` builds, exactly as `isOpenPr` is: this module never reads GitHub. Optional. */
  isCreditIndeterminate?: (taskId: string) => boolean;
  /** W1-T2397: forward to {@link NextRunnableOpts.openSiblingBuildFor} / `onOpenSiblingBuild`.
   *  Observation after selection only; never fold into `isOpenPr` or change dispatch. */
  openSiblingBuildFor?: NextRunnableOpts["openSiblingBuildFor"];
  onOpenSiblingBuild?: NextRunnableOpts["onOpenSiblingBuild"];
  /** W1-T177: an OPTIONAL fresh, live re-read of one candidate in-flight PR's GitHub state — see
   *  {@link NextRunnableOpts.readLiveState} for the full contract. Optional. */
  readLiveState?: LiveStateReader;
  /** W1-T5719: per-read ceiling for {@link readLiveState}; a read past it is unknown. Default
   *  {@link DEFAULT_LIVE_STATE_TIMEOUT_MS}. */
  liveStateTimeoutMs?: number;
  /** W1-T1035: an OPTIONAL fresh re-check of whether a just-observed MERGED PR credits the task it
   *  was opened for — see {@link NextRunnableOpts.isLiveMergeCredited} for the discrimination. */
  isLiveMergeCredited?: (taskId: string, prNumber: number) => boolean;
  /** W1-T916/W1-T3722: injected `git ls-remote --heads origin 'run-*'` output; this module stays pure.
   *  Read initially and after non-merged work, then parse via {@link runBranchTaskIds} for
   *  {@link NextRunnableOpts.hasPushedRunBranch}. TRAP: a predicate permits per-candidate I/O. */
  readPushedRunBranches?: () => string;
  /** W1-T1207/W1-T3722: batched `pulls?state=closed` rows, refreshed with run branches and parsed by
   *  {@link closedUnmergedRunBranchRefs}. Unlike the branch reader's fail-open, throws mean "":
   *  no exclusions, all pushed refs still block. False blocks delay; false dispatch races live work. */
  // Why: the five operator-closed exclusions that motivated it (W1-T1207) — docs/forensics/drain.md.
  readClosedRunBranchPrs?: () => string;
  /** W1-T4002: current sweep's bounded `planOnlyRunBranchReceipts`, consumed by
   *  {@link unmatchedRunRefsRemainBlocking}. Read once per pass with run branches, never per candidate.
   *  Without a reader (plain `rmd drain` has no full sweep), pushed branches keep blocking. */
  readPlanOnlyRunBranchReceipts?: () => readonly PlanOnlyRunBranchReceipt[];
  /** The ORPHAN release's evidence ({@link orphanRunBranchReleased}), read with the branch sweep.
   *  Absent means no ref is released as an orphan, exactly the behaviour before it existed. */
  readOrphanRunBranchEvidence?: () => OrphanRunBranchEvidence | undefined;
  /** W1-T2286: share {@link ObservedScopeByTask} between {@link NextRunnableOpts.observedByTask}'s
   *  pack and {@link runDrainLanes}' direct `partitionByFileOverlap`; both default to `NO_OBSERVED_SCOPE`.
   *  Selection and admission must agree on effective scope. */
  observedByTask?: ObservedScopeByTask;
  /** The per-task dispatch CIRCUIT BREAKER (P29(ii)), re-derived from the ledger each call — the
   *  same freshness contract as `refreshMerged`/`isOpenPr`. Optional. */
  isCircuitTripped?: (taskId: string) => boolean;
  /** Called once per task whose breaker trips this tick — the real wiring escalates one deduped
   *  needs-human issue naming the loop. */
  onCircuitBreak?: (task: Task) => void;
  /** What the breaker SAW, from the same memoised evaluation the predicates answered from
   *  (run-task.ts's `breakerGateFor().detailFor`), spread onto the refusal row. Optional. */
  breakerDetail?: (taskId: string) => Record<string, unknown> | undefined;
  /** W1-T316 (wiring W1-T271's predicate): THE LIFETIME DISPATCH CAP, re-derived from the ledger each
   *  call and, unlike the streak breaker, never reset by a `pr.opened` line. Optional. */
  isLifetimeCapExceeded?: (taskId: string) => boolean;
  /** Called once per task excluded by the lifetime cap — mirrors `onCircuitBreak`'s contract, so
   *  this exclusion is never a silent skip. */
  onLifetimeCapExceeded?: (task: Task) => void;
  /** W1-T4025: async adaptive follow-up routing for repeated attributable work. It runs after the
   * current selection/dispatch settles, so no healthy PR waits on the judge. */
  onLifetimePressure?: (tasks: readonly Task[]) => Promise<void>;
  /** W1-T317 (wiring `checkCostGovernor`, sweep.ts): THE DAILY COST CEILING, re-derived each call.
   *  One answer per tick rather than per task, so it is consulted directly in the loop beside
   *  `checkStop`/`checkPause`/headroom. INVARIANT: never consulted from `runSweep` or its deps —
   *  stranding in-flight work to save money is a worse failure than the spend. Optional. */
  checkCostGovernor?: () => CostGovernorResult | undefined;
  /** W1-T321 (wiring `checkQueueGovernor`, sweep.ts, the W1-T121 23-open-PR incident): THE WIP
   *  CEILING, re-derived from the open-PR count each call, consulted before `nextRunnable` is called,
   *  and it STOPS the pass outright. Distinct from `openPrCount` below, which only SIZES a pass.
   *  INVARIANT: never consulted from `runSweep` or its deps — drainage must never be gated. Optional. */
  checkQueueGovernor?: () => QueueGovernorResult | undefined;
  /** W1-T5347 (wiring W1-T1038's `memoryGovernorGateFor`): THE HOST MEMORY FLOOR, a fresh
   *  `/proc/meminfo` reading per call. Consulted per lane through `checkDispatchGovernors` and, since
   *  W1-T5404, once per single-lane pass in `runDrain`; a throw fails OPEN at both. Never consulted
   *  from the sweep. Optional. */
  checkMemoryGovernor?: () => MemoryGovernorResult | undefined;
  /** W1-T7720: the unreadable-memory streak tracker and the reservation-store read — see {@link DispatchGovernorDeps}. */
  memoryReadTracker?: MemoryReadTracker;
  readMemoryStoreFailure?: () => string | undefined;
  /** The QUIET-HOURS hold, read per single-lane pass and per lane through `checkDispatchGovernors`.
   *  A throw fails open in both loops; the single-lane pass logs the error (W1-T5657). */
  checkQuietHours?: DispatchGovernorDeps["checkQuietHours"];
  /** Fresh actual-start reading for NEW implement only; throwing UNKNOWN is a named deferral. */
  checkHeavyNewBuild?: DispatchGovernorDeps["checkHeavyNewBuild"];
  /** W1-T119: true when a task's own GitHub read is INDETERMINATE, re-derived from the SAME
   *  projection `refreshMerged` just built — the same freshness contract as `isOpenPr`. Optional. */
  isIndeterminate?: (taskId: string) => boolean;
  isIndependentFailureBlocked?: NextRunnableOpts["isIndependentFailureBlocked"];
  /** Called once per task excluded because its own read is indeterminate. */
  onIndeterminate?: (task: Task) => void;
  /** Run ONE task through the existing run-task path (default = runTask). */
  runOne: (taskId: string) => Promise<RunResult>;
  /** Read current /usage; `undefined` ⇒ unavailable (the headroom check is skipped). MAY return a
   *  promise: widened rather than made `async`, so every existing synchronous supplier keeps working
   *  byte-for-byte. The daemon needs it because the SDK reading is a control request on a session. */
  readUsage?: () => UsageSnapshot | undefined | Promise<UsageSnapshot | undefined>;
  /** Fleet control (W1-T11, MASTER-PLAN §4A/§4B): a defined return means a hard STOP, and the string
   *  is the detail. Checked FIRST every tick, so it takes precedence over PAUSE and wins any race. */
  checkStop?: () => string | undefined;
  /** Fleet control (W1-T11): a defined return means a graceful PAUSE. Checked between iterations only,
   *  AFTER `runOne` resolves, so an in-flight task always completes and no new spawn follows. */
  checkPause?: () => string | undefined;
  /** One ledger line per task + terminal reason (reuses run-task's ledger). */
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** W1-T172/W1-T3144: CURRENT complete open-board count, re-derived from the SAME board batch
   *  `refreshMerged` read, including PRs not attributable to a task on current main, never a second
   *  GitHub read. Sizes only the multi-lane path alongside `DrainOpts.wipLimit`. */
  openPrCount?: () => number;
  /** The WHOLE open board (fleet-owned plus foreign) from the same batch, for the open-PR build
   *  backoff (`DrainOpts.buildBackoff`). */
  boardOpenPrCount?: () => number;
  /** The reading behind `checkQueueGovernor`'s most recent ADMISSION (undefined after a deferral or
   *  before any consultation). Present, it sizes the lane budget — see `LaneBudgetInput.queueAdmission`. */
  readQueueAdmission?: () => QueueAdmissionReading | undefined;
}

/** The drain loop. Deterministic, with no LLM decisions. Each iteration: re-derive status, check
 *  headroom, pick the next runnable, run it, and stop on any halting verdict. `opts.laneCount >= 2`
 *  hands off to {@link runDrainLanes}, entirely separate code so this loop cannot drift under lane
 *  changes; omitted or <= 1 runs the single-task loop below. */
/** W1-T3216: produce operator-released ids ONCE PER PASS, never per candidate (ledger I/O).
 *  #4715's unconnected producer is the trap: both dispatch paths must wire this read.
 *  No reader means an empty set, never an open door. */
export function resolveReleasedIds(deps: ReleaseReaders, plan?: Plan): ReadonlySet<string> {
  return resolveReleases(deps, plan).ids;
}

/** W1-T10348: the two release records every admission site reads, as seams (this module keeps no `fs`). */
export type ReleaseReaders = Pick<DrainDeps, "readLedgerLines" | "readDurableReleases">;

export type ReleaseAuthor = "operator" | "machine";

/** W1-T10348: what one pass's release read resolved, honoured and set aside alike, so a filter can name either. */
export interface ReleaseResolution {
  /** The releases dispatch honours. */
  ids: ReadonlySet<string>;
  /** Who released each id read, honoured or set aside. */
  authors: ReadonlyMap<string, ReleaseAuthor>;
  /** Releases held for escalation, unknown history or explicit operator reapproval. */
  setAside: ReadonlySet<string>;
  reapprovalRequired?: ReadonlySet<string>;
  unknownReleaseHistory?: ReadonlySet<string>;
  /** Why operator-releases.json could not be read; the ledger's releases still stand. */
  durableUnreadable?: string;
  /** Why the ledger could not be read; the durable releases still stand. */
  ledgerUnreadable?: string;
}

/** Resolve both stores against the current contract. Legacy or drifted human receipts require
 *  explicit reapproval, and a machine receipt cannot clear that hold. A matching operator receipt
 *  is independent positive authority; a machine also needs readable operator history and cannot
 *  override a current-pin escalation. No plan means no qualified release. */
export function resolveReleases(deps: ReleaseReaders, plan?: Plan): ReleaseResolution {
  let lines: readonly string[] = [];
  let durable: ReleaseEvidence = new Map();
  let ledgerUnreadable: string | undefined;
  let durableUnreadable: string | undefined;
  try { lines = deps.readLedgerLines?.() ?? []; } catch (e) {
    // Carry ledgerUnreadable to the caller; an unreadable store is distinct from an empty history.
    ledgerUnreadable = String((e as Error)?.message ?? e);
  }
  try { durable = deps.readDurableReleases?.() ?? new Map(); } catch (e) {
    // Carry durableUnreadable to the caller and refuse machine receipts that cannot exclude a human hold.
    durableUnreadable = String((e as Error)?.message ?? e);
  }
  const { authors, reapproval, unknownHistory } = qualifyReleaseEvidence(lines, durable, releaseContractPins(plan?.tasks ?? []));
  const ids = new Set<string>();
  const setAside = new Set<string>(reapproval);
  const unknownReleaseHistory = new Set<string>();
  for (const [id, author] of authors) {
    const t = plan?.byId.get(id);
    const escalated = plan === undefined || (t?.risk_ruling?.action === "escalate" && t.risk_ruling.pin === taskRulingPin(t));
    if (author === "machine" && (durableUnreadable !== undefined || unknownHistory)) { setAside.add(id); unknownReleaseHistory.add(id); }
    else if (author === "machine" && escalated) setAside.add(id);
    else ids.add(id);
  }
  return {
    ids, authors, setAside, reapprovalRequired: reapproval, unknownReleaseHistory,
    ...(durableUnreadable !== undefined ? { durableUnreadable } : {}),
    ...(ledgerUnreadable !== undefined ? { ledgerUnreadable } : {}),
  };
}

/**
 * RECORD-TASK ROUTING LOG (W1-T4818). The selection scan re-offers a record task every tick, so the
 * ledger line is written at most once per task id per drain run (`seen` is the run's own set).
 */
export function recordTaskRoutedLogger(
  seen: Set<string>,
  log: (event: string, detail: Record<string, unknown>) => void,
): (task: Task) => void {
  return (t) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    log("dispatch.record_task_routed", { task: t.id });
  };
}

/** W1-T5351: `recordTaskRoutedLogger`'s twin — one `dispatch.operator_build_routed` row per task id
 *  per drain run, naming the workflow paths so an operator sees what to hand-build. The daemon runs on across plan
 *  reloads, so it passes `revisionOf` (W1-T13159): one row per task and contract revision, with the revision on it. */
export function operatorBuildRoutedLogger(
  seen: Set<string>,
  log: (event: string, detail: Record<string, unknown>) => void,
  revisionOf?: (task: Task) => string,
): (task: Task) => void {
  return (t) => {
    const revision = revisionOf?.(t);
    const key = revision === undefined ? t.id : `${t.id}\u0000${revision}`;
    if (seen.has(key)) return;
    seen.add(key);
    log("dispatch.operator_build_routed", {
      task: t.id, paths: workflowPaths(t), ...(revision === undefined ? {} : { contract_revision: revision }),
    });
  };
}

export async function runDrain(plan: Plan, deps: DrainDeps, opts: DrainOpts = {}): Promise<DrainSummary> {
  if ((opts.laneCount ?? 1) >= 2) return runDrainLanes(plan, deps, opts);

  const max = opts.max ?? DEFAULT_MAX;
  const log = deps.log ?? (() => {});
  // W1-T3216: ONCE, here at the pass boundary — see resolveReleasedIds' doc for why not per task.
  const releasedIds = resolveReleasedIds(deps, plan);
  const attempted: string[] = [];
  const merged: string[] = [];
  /** Non-merged, non-halting outcomes (NON_HALTING_VERDICTS) — recorded, never credited. */
  const continued: NonNullable<DrainSummary["continued"]> = [];
  /** The same ids as a set — the selection guard's input, so a continued task is never re-offered. */
  const continuedIds = new Set<string>();
  let costUsd = 0;
  /** How many candidates the CURRENT pass declined as indeterminate — a gateway that could not
   *  ANSWER, never a task that is genuinely ineligible. Counted so the terminal can say why it
   *  stopped: a throttled gateway and an empty frontier both end in `no_runnable`. */
  let indeterminateDeclines = 0;
  // W1-T290: the daemon's bounded-degraded ceiling, ported — CONSECUTIVE unreadable `/usage`
  // reads, not any-unreadable. Reset to 0 on any successful read.
  let consecutiveUnreadable = 0;
  const headroomEnabled = opts.headroomEnabled ?? true;
  const unreadableDegradedLimit = opts.unreadableDegradedLimit ?? UNREADABLE_DEGRADED_LIMIT;
  // P29(ii): dedup escalation callbacks per run; the predicate still excludes on every tick.
  const circuitEscalated = new Set<string>();
  // W1-T4818: one `dispatch.record_task_routed` line per record task per run, not one per pass.
  const routedRecordTasks = new Set<string>();
  const routedOperatorBuilds = new Set<string>(); // W1-T5351: same once-per-run discipline.
  // W1-T4025: repeated attributable work is observed once per selection and handed to the
  // asynchronous judge after the current task settles. It never blocks the selected task.
  const lifetimePressureTasks = new Map<string, Task>();
  const flushLifetimePressure = async (): Promise<void> => {
    if (lifetimePressureTasks.size === 0 || deps.onLifetimePressure === undefined) return;
    const tasks = [...lifetimePressureTasks.values()];
    lifetimePressureTasks.clear();
    try {
      await deps.onLifetimePressure(tasks);
    } catch (error) {
      log("dispatch.lifetime_pressure.failed", { tasks: tasks.map((task) => task.id), error: String(error) });
    }
  };

  const summary = (stopReason: StopReason, stopDetail?: string): DrainSummary => {
    // `indeterminateDeclines` is emitted ALWAYS, including as 0. Omitting it when zero would put
    // the ambiguity straight back — absent would mean either "nothing was indeterminate" or "this
    // build does not count". An explicit 0 states that the frontier was READ and found empty.
    const s: DrainSummary = { attempted, merged, continued, stopReason, stopDetail, indeterminateDeclines, costUsd, resumeCommand: resumeCommand(opts) };
    log("drain.summary", { ...s });
    return s;
  };

  // W1-T916/W1-T3722 — read once for the initial selection, then refresh after a non-merged
  // dispatch. A run can open its PR after this snapshot and before the next selection; retaining
  // the old set across that boundary recreates the stale-absent duplicate-build window.
  let pushedRunBranches: ReadonlySet<string> | undefined;
  let pushedRunRefs: readonly PushedRunRef[] = [];
  let closedUnmergedRunBranches: ReadonlySet<string> | undefined;
  // W1-T4002: the exception's own evidence, re-read alongside the branch sweep above so a receipt
  // never outlives the pass that proved it.
  let planOnlyReceipts: readonly PlanOnlyRunBranchReceipt[] = [];
  let orphanEvidence: OrphanRunBranchEvidence | undefined;
  const reportedRunBranchReleases = new Set<string>();
  const refreshRunBranchState = (): void => {
    const raw = deps.readPushedRunBranches?.();
    pushedRunBranches = raw !== undefined ? runBranchTaskIds(raw) : undefined;
    pushedRunRefs = raw !== undefined ? parsePushedRunRefs(raw) : [];
    closedUnmergedRunBranches = deps.readClosedRunBranchPrs
      ? closedUnmergedRunBranchRefs(deps.readClosedRunBranchPrs())
      : undefined;
    planOnlyReceipts = deps.readPlanOnlyRunBranchReceipts?.() ?? [];
    orphanEvidence = deps.readOrphanRunBranchEvidence?.();
  };
  refreshRunBranchState();
  while (attempted.length < max) {
    // FLEET CONTROL (W1-T11): checked FIRST every tick, so a hard STOP wins any race against PAUSE.
    // Neither check can interrupt a running task: `runOne` is awaited to completion before the loop
    // returns here, which is the drain-and-hold guarantee.
    const stopped = deps.checkStop?.();
    if (stopped) {
      log("drain.stop", { detail: stopped });
      return summary("stopped", stopped);
    }
    const paused = deps.checkPause?.();
    if (paused) {
      log("drain.pause", { detail: paused });
      return summary("paused", paused);
    }

    const isMerged = deps.refreshMerged();

    // --until satisfied ⇒ done (target task has merged).
    if (opts.until && isMerged(opts.until)) return summary("until_reached", opts.until);

    // HEADROOM: never hammer a nearly-exhausted pool. An at/near-limit reading STOPS the drain with
    // the reset time reported. An unreadable read is BOUNDED best-effort (W1-T290): within
    // `unreadableDegradedLimit` CONSECUTIVE misses the drain still dispatches, beyond it stops rather
    // than dispatching blind, and one successful read resets the count. Gated by `headroomEnabled`.
    if (deps.readUsage) {
      const snap = await deps.readUsage();
      const over = snap ? headroomExhausted(snap, opts.headroomLimitPct) : null;
      if (over) {
        log("drain.headroom", { window: over.window, percent_used: over.percentUsed, resets_at: over.resetsAt });
        return summary("headroom_exhausted", `${over.window} at ${over.percentUsed}% — resets ${over.resetsAt}`);
      }
      if (snap) {
        consecutiveUnreadable = 0;
      } else if (headroomEnabled) {
        consecutiveUnreadable++;
        if (consecutiveUnreadable > unreadableDegradedLimit) {
          log("drain.headroom.degraded", {
            consecutive_unreadable: consecutiveUnreadable,
            degraded_limit: unreadableDegradedLimit,
            note: "usage probe failed beyond the bounded allowance — stopping, not dispatching; see usage.probe_failed for the stage",
          });
          return summary(
            "headroom_degraded",
            headroomDegradedDetail(consecutiveUnreadable, unreadableDegradedLimit),
          );
        }
        log("drain.headroom.unavailable", {
          consecutive_unreadable: consecutiveUnreadable,
          degraded_limit: unreadableDegradedLimit,
          note: "usage probe failed — bounded degraded-mode allowance, still dispatching; see usage.probe_failed for the stage",
        });
      } else {
        // GOVERNOR DISABLED (operator ruling fb-1784894405468-a4153e): an unreadable read is ABSENT
        // TELEMETRY, never a hold. Reset the counter so a later enable starts clean.
        consecutiveUnreadable = 0;
      }
    }

    // DAILY COST CEILING (W1-T317): a global gate, checked here in the same position as headroom,
    // before `nextRunnable` is called. STOPS the pass outright; drainage never runs through this loop.
    // W1-T5529: a throw FAILS CLOSED, as the per-lane `unreadable` verdict does — the pass ends.
    const costRead = readPassGovernor("cost", () => deps.checkCostGovernor?.(), log);
    if (costRead.kind === "unreadable") return summary(costRead.stopReason, costRead.stopDetail);
    const costGoverned = costRead.result;
    if (costGoverned) {
      log("drain.cost_governor", {
        observed_day_cost_usd: costGoverned.observedDayCostUsd,
        daily_cost_ceiling_usd: costGoverned.ceilingUsd,
      });
      return summary(
        "cost_governor_deferred",
        `$${costGoverned.observedDayCostUsd.toFixed(2)} spent today at/over the $${costGoverned.ceilingUsd.toFixed(2)} daily ceiling — new dispatch deferred`,
      );
    }

    // QUEUE GOVERNOR / WIP CEILING (W1-T321): a global gate, checked in the same position as the cost
    // governor. STOPS the pass outright; drainage never runs through this loop. A throw fails closed.
    const queueRead = readPassGovernor("queue", () => deps.checkQueueGovernor?.(), log);
    if (queueRead.kind === "unreadable") return summary(queueRead.stopReason, queueRead.stopDetail);
    const queueGoverned = queueRead.result;
    if (queueGoverned && !(await canExpeditePastWip(queueGoverned, plan, deps))) {
      return summary("queue_governor_deferred", queueHeldStop(queueGoverned, log));
    }

    // HOST MEMORY FLOOR (W1-T5404): ordered after queue as `checkDispatchGovernors` orders it. A
    // TRANSIENT throw FAILS OPEN, as it does there — logged, then this pass dispatches as if admitted.
    // W1-T7720: a SUSTAINED unreadable streak (the same tracker the daemon path uses) holds the pass.
    const memoryRead = consultMemoryReads(deps);
    if (memoryRead.probeError !== undefined) log("drain.memory_governor.unreadable", { error: memoryRead.probeError });
    const memoryGoverned: MemoryGovernorResult | undefined = memoryRead.governed;
    if (memoryGoverned) {
      log("drain.memory_governor", {
        observed_available_mib: memoryGoverned.observedAvailableMib,
        memory_floor_mib: memoryGoverned.floorMib,
      });
      return summary(
        "memory_governor_deferred",
        `${memoryGoverned.observedAvailableMib} MiB available below the ${memoryGoverned.floorMib} MiB memory floor — new dispatch deferred`,
      );
    }

    if (memoryRead.hold) {
      log("drain.memory_unreadable", governorDeferPayload({ kind: "memory_unreadable", hold: memoryRead.hold }));
      return summary("memory_governor_deferred", memoryUnreadableDetail(memoryRead.hold, "new dispatch deferred"));
    }

    let quietHours: ReturnType<NonNullable<DrainDeps["checkQuietHours"]>>;
    try {
      quietHours = deps.checkQuietHours?.();
    } catch (e) {
      log("drain.quiet_hours.unreadable", { error: e instanceof Error ? e.message : String(e) });
    }
    if (quietHours) {
      log("drain.quiet_hours", governorDeferPayload({ kind: "quiet_hours", result: quietHours }));
      return summary(
        "quiet_hours_deferred",
        `quiet hours hold${quietHours.detail ? `: ${quietHours.detail}` : ""} — new dispatch deferred`,
      );
    }

    const currentPushedRunBranches = pushedRunBranches;
    const currentClosedUnmergedRunBranches = closedUnmergedRunBranches;
    const currentPushedRunRefs = pushedRunRefs;
    const currentPlanOnlyReceipts = planOnlyReceipts;
    const currentOrphanEvidence = orphanEvidence;
    // W1-T5719: the candidates' live PR states are read CONCURRENTLY and OFF THE LOOP, each bounded,
    // BEFORE the synchronous selectors rank anything; a timed-out read is unknown, as a failed one is.
    const prefetchedLive = deps.readLiveState
      ? await prefetchLiveStates(plan, isMerged, deps.isOpenPr, deps.readLiveState, deps.liveStateTimeoutMs)
      : undefined;
    const skipOpts: NextRunnableOpts = {
      beginSelectionPass: deps.beginSelectionPass,
      clock: deps.clock,
      readPrecondition: deps.readPrecondition,
      inputAnswer: deps.inputAnswer,
      onPreconditionUnmet: (task, unmet) => log("dispatch.precondition_unmet", { task: task.id, ...unmet }),
      dispatchValueContext: deps.buildDispatchValueContext?.(plan, isMerged),
      // W1-T3216: the released set, resolved once per pass above — forwarded at BOTH skipOpts
      // sites so the single-lane and multi-lane passes cannot answer the same task differently.
      releasedIds,
      isOpenPr: deps.isOpenPr,
      isCreditIndeterminate: deps.isCreditIndeterminate,
      // W1-T2397: forwarded at BOTH `skipOpts` sites, so the single-lane and multi-lane passes
      // observe identically — the same reason `observedByTask` is carried at both.
      openSiblingBuildFor: deps.openSiblingBuildFor,
      onOpenSiblingBuild: deps.onOpenSiblingBuild,
      // W1-T2286: unused by this single-lane path, carried only so `NextRunnableOpts` is filled the
      // same way at both `skipOpts` sites. See `DrainDeps.observedByTask`.
      observedByTask: deps.observedByTask,
      // W1-T916/W1-T3722: the current selection's branch state is already read above this loop
      // (and refreshed after non-merged work), so this closure is a set-membership test and never
      // a per-candidate round trip. W1-T1207: a branch keeps blocking unless its PR is CLOSED AND
      // UNMERGED. With no reader injected both are undefined and the old behavior is unchanged.
      // W1-T4002: `stillBlockedByPushedRunBranch` folds in the plan-only exception — see its own
      // doc for why this is the ONE decision both selection loops make.
      ...(currentPushedRunBranches
        ? {
            hasPushedRunBranch: (id: string) => {
              const stillBlocked = stillBlockedByPushedRunBranch(
                id,
                currentPushedRunBranches,
                currentClosedUnmergedRunBranches,
                currentPushedRunRefs,
                currentPlanOnlyReceipts,
                currentOrphanEvidence,
              );
              if (!stillBlocked) {
                const refsForTask = currentPushedRunRefs.filter((r) => r.taskId === id);
                if (refsForTask.length > 0) logPlanOnlyRunBranchException(log, id, refsForTask, currentPlanOnlyReceipts, currentOrphanEvidence, reportedRunBranchReleases);
              }
              return stillBlocked;
            },
            // RIDES THE EXISTING ROW (W1-T534): `dispatch.skipped` with its own reason, never a new
            // step. The task is not marked done and burns no strike — it is offered again once the
            // branch is gone, so this is a skip and never a terminal state.
            onSkipRunBranch: (t: Task) =>
              log("dispatch.skipped", { task: t.id, reason: "run-branch-already-pushed" }),
          }
        : {}),
      // IN-FLIGHT (W1-T80): a legible skip on console and ledger, then the drain proceeds — an open
      // PR must not halt the drain the way a block does.
      onSkip: (t, prNumber) => log("dispatch.skipped", { task: t.id, reason: "open-pr", pr_number: prNumber }),
      // W1-T177: wrap the injected reader so a FAILED read is LEDGERED here. It still resolves to
      // undefined, so `nextRunnable`'s fail-open contract is unchanged; the failure is just legible.
      readLiveState: prefetchedLive
        ? (taskId, prNumber) => {
            const state = prefetchedLive.read(taskId, prNumber);
            if (state === undefined) {
              log("dispatch.live_state_indeterminate", {
                task: taskId,
                pr_number: prNumber,
                ...(prefetchedLive.timedOut.has(taskId) ? { timed_out: true } : {}),
              });
            }
            return state;
          }
        : undefined,
      // W1-T177: the cached in-flight snapshot was stale, so this task is NOT blocked. Ledgered
      // distinctly, naming the observed terminal state rather than the misleading "open-pr" reason
      // a stale read produced (the #388 fixture).
      onStoodDown: (t, prNumber, state) =>
        log("dispatch.stood_down", { task: t.id, pr_number: prNumber, state, reason: "cached in-flight read was stale" }),
      // W1-T1035: the fresh MERGED read ALSO credits this task — the credit projection was simply
      // behind. Ledgered under its own step, alongside `dispatch.stood_down`, so an operator can
      // tell "stood down, still runnable" from "stood down, now excluded".
      isLiveMergeCredited: deps.isLiveMergeCredited,
      onStaleCreditExcluded: (t, prNumber, state) =>
        log("dispatch.stale_credit_excluded", {
          task: t.id,
          pr_number: prNumber,
          state,
          reason: "credit projection was stale — the live merge already credits this task",
        }),
      isIndeterminate: deps.isIndeterminate,
      isIndependentFailureBlocked: deps.isIndependentFailureBlocked,
      // INDETERMINATE (W1-T119): a legible ledger line every tick it is consulted, then the drain
      // proceeds — a throttled read on one task must not stall everything else dispatchable.
      onIndeterminate: (t) => {
        log("dispatch.indeterminate", { task: t.id, ...deps.breakerDetail?.(t.id) });
        // COUNTED, not merely logged. This ledger line has always existed; what did not exist was
        // any way for the TERMINAL to say the frontier was unreadable rather than empty.
        indeterminateDeclines++;
        deps.onIndeterminate?.(t);
      },
      isCircuitTripped: deps.isCircuitTripped,
      // CIRCUIT BREAKER (P29(ii)): a legible ledger line every tick it is consulted, but the caller's
      // escalation hook fires AT MOST ONCE per task id per drain run. The drain proceeds, never halts.
      onCircuitBreak: (t) => {
        log("dispatch.circuit_broken", { task: t.id, ...deps.breakerDetail?.(t.id) });
        if (!circuitEscalated.has(t.id)) {
          circuitEscalated.add(t.id);
          deps.onCircuitBreak?.(t);
        }
      },
      onRecordTaskRouted: recordTaskRoutedLogger(routedRecordTasks, log),
      onOperatorBuildRouted: operatorBuildRoutedLogger(routedOperatorBuilds, log),
      isLifetimeCapExceeded: deps.isLifetimeCapExceeded,
      // LIFETIME DISPATCH CAP (W1-T316/W1-T271): a legible ledger line every tick, with the
      // caller's legacy observation hook fired at most once per task id per drain run.
      onLifetimeCapExceeded: (t) => {
        log("dispatch.lifetime_pressure", { task: t.id });
        if (!lifetimePressureTasks.has(t.id)) {
          lifetimePressureTasks.set(t.id, t);
          deps.onLifetimeCapExceeded?.(t);
        }
      },
      onLifetimePressure: (t) => lifetimePressureTasks.set(t.id, t),
      // Never re-offer a task this pass already continued past — see the guard in
      // isDispatchEligible for why this cannot rely on `isOpenPr` alone.
      excludeIds: continuedIds,
      expeditesOnly: queueGoverned !== undefined,
    };
    // CURATION (W1-T140): a curated selection overrides the natural DAG scan entirely. RESET PER
    // SELECTION, NOT ACCUMULATED: the terminal's question is about the pass that actually GAVE UP,
    // not a gateway hiccup three passes ago that has since cleared.
    indeterminateDeclines = 0;
    const next = opts.curated
      ? nextCurated(plan, opts.curated, attempted, isMerged, skipOpts)
      : nextRunnable(plan, isMerged, skipOpts);
    if (!next) {
      await flushLifetimePressure();
      if (queueGoverned) return summary("queue_governor_deferred", queueHeldStop(queueGoverned, log));
      return summary("no_runnable", noRunnableDetail({ indeterminate: indeterminateDeclines }));
    }

    const start = queueGoverned ? await checkExpeditedStart(plan, deps) : undefined;
    if (start?.verdict) {
      const held = allLanesHeldStop(start.verdict);
      return summary(held.stopReason, held.stopDetail);
    }

    // After ALL awaited reads and both natural/curated selection paths; never a pass/tick gate.
    const reservation = checkNewBuildReservation(deps, next);
    if (reservation) {
      log("dispatch.new_build_held", { task: next.id, ...newBuildReservationPayload(reservation) });
      await flushLifetimePressure();
      return summary("new_build_deferred", reservation.reason);
    }
    log("drain.iteration", { task: next.id, attempted: attempted.length + 1, max });
    attempted.push(next.id);
    let result: RunResult;
    try {
      result = await (start?.governor ? runExpeditedPastWip(deps.log!, next, start.governor, () => deps.runOne(next.id)) : deps.runOne(next.id));
    } catch (e) {
      await flushLifetimePressure();
      // W1-T11136: the same classifier as the parallel settle, so one task's delivery failure ends its lane here too.
      const delivery = laneDeliveryFailure(e);
      if (delivery) {
        continued.push({ taskId: next.id, verdict: "lane_failed" });
        continuedIds.add(next.id);
        log("drain.lane_failed", laneFailedRow(next.id, delivery));
        continue;
      }
      return summary("error", `${next.id}: ${String((e as Error)?.message ?? e)}`);
    }
    await flushLifetimePressure();
    costUsd += result.costUsd;

    if (haltsDrain(result)) {
      // STOP-ON-BLOCK: a blocked task's dependents would build on missing work.
      log("drain.blocked", { task: next.id, verdict: result.verdict, pr_url: result.prUrl });
      return summary("blocked", `${next.id} → ${result.verdict}${result.prUrl ? ` (${result.prUrl})` : ""}`);
    }
    if (!result.merged) {
      // CONTINUED, NOT CREDITED (see NON_HALTING_VERDICTS): the drain keeps its remaining budget, but
      // the task is NOT added to `merged`, so the dependency filter still refuses its dependents.
      // None of these verdicts advanced the task, so none may credit it.
      continued.push({ taskId: next.id, verdict: result.verdict, prUrl: result.prUrl });
      continuedIds.add(next.id);
      log("drain.continued", { task: next.id, verdict: result.verdict, pr_url: result.prUrl });
      refreshRunBranchState();
      continue;
    }
    merged.push(next.id);
    if (opts.until && next.id === opts.until) return summary("until_reached", opts.until);
  }
  return summary("max_reached", `${max} task(s)`);
}

// ────────────────────────────────────────────────────────────────────────────
// W1-T172 — PARALLEL DISPATCH. Ratifies P19's dispatch half (DECISIONS.md 2026-07-21): N lanes bounded
// by the governor's WIP limit, with W1-T80's dedup and W1-T149's breaker reused unchanged through
// `runnableCandidates`, and W1-T171's `partitionByFileOverlap` adding the across-candidate check the
// single-task loop never needed. Little's law is the argument one layer up: lanes raise the RATE at
// which the governor's bounded WIP fills, never the bound itself.
// ────────────────────────────────────────────────────────────────────────────

/** {@link laneDispatchBudget}'s input — one pass's governor consultation. */
export interface LaneBudgetInput {
  /** `SweepPolicy.dispatchLanes` (W1-T172) — the row this drain was configured with. */
  laneCount: number;
  /** `SweepPolicy.wipLimit` (W1-T121), when the governor is wired at this call site. */
  wipLimit?: number;
  /** The current observed open-PR count — the governor's other input. */
  openPrCount?: number;
  /** The queue governor's own ADMITTING reading this pass, when the wiring exposes it. Present, it
   *  sizes the budget instead of the static `wipLimit`/`openPrCount` pair: the governor admits against
   *  its adaptive bound less stuck PRs (#10510), so the static pair could size an admitted pass to zero
   *  and idle every lane behind a governor that said yes (measured 2026-10-10 13:38-14:01Z). */
  queueAdmission?: QueueAdmissionReading;
  /** Open-PR build backoff (open-pr-build-backoff.ts): the WHOLE open board this pass builds for
   *  (owned and foreign) and the backoff policy. Both present, the budget never exceeds the backoff's
   *  lane ceiling; either absent leaves the budget as before. */
  openPrBackoff?: { boardOpenPrCount: number | undefined; policy: OpenPrBuildBackoffPolicy | undefined };
  /** The local instance's fresh allocation and review backlog, with a current count of builds in flight. */
  flowAllocation?: {
    mode: FlowAllocationMode;
    instance: ReturnType<typeof computeFlowAllocation>["instances"][number] | undefined;
    buildsInFlight: number;
    reviewBacklog: number;
  };
}

/** The fields of an admitting {@link QueueGovernorResult} that size a lane pass. */
export type QueueAdmissionReading = Pick<QueueGovernorResult, "wipLimit" | "observedOpenCount" | "stuckOwnedCount" | "tier" | "baseWipLimit"> & {
  expiringLanes?: number;
};

/** THE GOVERNOR IS THE CEILING, NOT A SUGGESTION: how many tasks a pass may dispatch this tick —
 *  `min(laneCount, wipLimit - openPrCount)`, floored at 0. Omitting either governor input leaves it
 *  bounded by `laneCount` alone, the "an un-wired site behaves as before" contract every optional
 *  guard here carries. A fresh enforced flow share may further lower that ceiling. */
export function laneDispatchBudget(input: LaneBudgetInput): number {
  return laneDispatchDecision(input).budget;
}

/** Size new admissions and report a flow hold when the current allocation consumes all remaining room. */
export function laneDispatchDecision(input: LaneBudgetInput) {
  const budget = laneBudgetBeforeFlow(input);
  const flow = input.flowAllocation;
  const instance = flow?.instance;
  if (budget === 0 || flow?.mode !== "enforce" || !instance) return { budget };

  const remaining = Math.max(0, instance.shares.build - flow.buildsInFlight);
  if (remaining > 0) return { budget: Math.min(budget, remaining) };

  return { budget: 0, flowHold: {
    reason: "flow allocation",
    instance: instance.instance,
    build_share: instance.shares.build,
    builds_in_flight: flow.buildsInFlight,
    open_pull_requests: instance.open_pull_requests,
    in_flight_target: instance.in_flight_target,
    review_backlog: flow.reviewBacklog,
  } };
}

/** The backoff reading {@link laneDispatchBudget} applies to `input`, or undefined when un-wired. */
export function laneBudgetBackoff(input: Pick<LaneBudgetInput, "laneCount" | "openPrBackoff">): OpenPrBuildBackoffReading | undefined {
  const backoff = input.openPrBackoff;
  if (backoff?.boardOpenPrCount === undefined || backoff.policy === undefined) return undefined;
  return openPrBuildBackoff(backoff.boardOpenPrCount, input.laneCount, backoff.policy);
}

function laneBudgetBeforeFlow(input: LaneBudgetInput): number {
  const governed = laneBudgetBeforeBackoff(input);
  const backoff = laneBudgetBackoff(input);
  return backoff === undefined ? governed : Math.min(governed, backoff.laneCeiling);
}

function laneBudgetBeforeBackoff(input: LaneBudgetInput): number {
  const lanes = Math.max(0, input.laneCount);
  const admitted = input.queueAdmission;
  if (admitted) {
    if (admitted.tier === "draining") return Math.min(lanes, 1 + (admitted.expiringLanes ?? 0));
    const counted = admitted.observedOpenCount - (admitted.stuckOwnedCount ?? 0);
    return Math.min(lanes, Math.max(0, admitted.wipLimit - counted));
  }
  if (input.wipLimit === undefined || input.openPrCount === undefined) return lanes;
  const headroom = Math.max(0, input.wipLimit - input.openPrCount);
  return Math.min(lanes, headroom);
}

/** The `dispatch.wip_deferred` fields naming WHICH reading sized the pass to zero. Empty without an
 *  admission, so an un-wired site's row stays byte-identical to before. */
export function wipDeferredAdmissionFields(admitted: QueueAdmissionReading | undefined): Record<string, unknown> {
  if (!admitted) return {};
  return {
    budget_source: "queue_governor_admission",
    admitted_wip_limit: admitted.wipLimit,
    admitted_open_count: admitted.observedOpenCount,
    stuck_owned_count: admitted.stuckOwnedCount ?? 0,
    tier: admitted.tier ?? null,
  };
}

/** W1-T5529 — one PASS-LEVEL cost or queue reading, in either drain loop. A throw is logged with the
 *  error and answered `unreadable`, carrying that gate's deferral: the caller ends the pass on it, so
 *  it fails CLOSED as the per-lane `unreadable` verdict in `checkDispatchGovernors` does — never
 *  swallowed into "admitted". */
function readPassGovernor<T>(
  source: "cost" | "queue",
  read: () => T | undefined,
  log: NonNullable<DrainDeps["log"]>,
): { kind: "read"; result: T | undefined } | { kind: "unreadable"; stopReason: StopReason; stopDetail: string } {
  try {
    return { kind: "read", result: read() };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    log(source === "cost" ? "drain.cost_governor.unreadable" : "drain.queue_governor.unreadable", { error });
    return {
      kind: "unreadable",
      stopReason: source === "cost" ? "cost_governor_deferred" : "queue_governor_deferred",
      stopDetail: `${source} governor reading unreadable (${error}) — failing closed, new dispatch deferred`,
    };
  }
}

export function wipOnlyHold(result: QueueGovernorResult | undefined): result is QueueGovernorResult {
  return result?.deferred === true && result.tier === "growing" &&
    result.pressureHeld === false && result.measuredBound !== 0;
}

/** W1-T15171: a WIP-only hold (never a pressure hold), a declared expedite in the plan, and no admitted build still in
 *  flight. Shared by the drain and the core daemon loop, so the two admit by one rule. */
export async function canExpeditePastWip(
  result: QueueGovernorResult | undefined, plan: Plan, deps: Pick<DrainDeps, "readExpeditePastWipHistory" | "log">,
): Promise<boolean> {
  if (!wipOnlyHold(result) || !deps.readExpeditePastWipHistory || !deps.log ||
    !plan.tasks.some((task) => declaredExpediteReason(task) !== "")) return false;
  try {
    return !expeditePastWipInFlight(await deps.readExpeditePastWipHistory());
  } catch (e) {
    deps.log("drain.queue_governor.unreadable", { source: "expedite history", error: String(e) });
    return false;
  }
}

/** W1-T15171: the admission row, written before the build starts so its run's own rows follow it. The core daemon
 *  writes only this: its child's run.start, pr.opened and verdict rows settle it, across a restart too. */
export function logExpeditePastWip(log: NonNullable<DrainDeps["log"]>, task: Task, governor: QueueGovernorResult): void {
  log(EXPEDITE_PAST_WIP, { task_id: task.id, governor: queueGovernorDeferralFields(governor) });
}

/** W1-T15171: the settlement row: the run that ended, and its PR, so an open PR stays tracked until it is terminal.
 *  Written on a rejection too (no result), so a run refused or lost before any PR releases the admission. */
export function logExpeditePastWipSettled(
  log: NonNullable<DrainDeps["log"]>, taskId: string, result: RunResult | undefined, runId?: string,
): void {
  log(EXPEDITE_PAST_WIP_SETTLED, {
    task_id: taskId, build_run_id: result?.runId ?? runId, pr_url: result?.prUrl, merged: result?.merged,
  });
}

/** W1-T15171: the drain's in-process build, admitted and then settled with its run id and PR. */
async function runExpeditedPastWip(
  log: NonNullable<DrainDeps["log"]>, task: Task, governor: QueueGovernorResult, run: () => Promise<RunResult>,
): Promise<RunResult> {
  logExpeditePastWip(log, task, governor);
  let result: RunResult | undefined;
  try {
    result = await run();
    return result;
  } finally {
    logExpeditePastWipSettled(log, task.id, result);
  }
}

function queueHeldStop(result: QueueGovernorResult, log: NonNullable<DrainDeps["log"]>): string {
  log("drain.queue_governor", { observed_open_count: result.observedOpenCount, wip_limit: result.wipLimit });
  return `${result.observedOpenCount} open PRs at/over the ${result.wipLimit} WIP limit — new dispatch deferred`;
}

/** W1-T15171: one start's governor reading. The queue's WIP-only hold yields to the expedite; every other governor,
 *  and a queue hold the expedite cannot pass, still refuses. */
export async function checkExpeditedStart(
  plan: Plan, deps: DispatchGovernorDeps & Pick<DrainDeps, "readExpeditePastWipHistory" | "log">, dailyCostCeilingUsd?: number,
): Promise<{
  verdict?: DispatchGovernorVerdict;
  governor?: QueueGovernorResult;
}> {
  let governor: QueueGovernorResult | undefined;
  let queued: QueueGovernorResult | undefined;
  try {
    queued = deps.checkQueueGovernor?.();
  } catch (error) {
    // This second read follows selection. Keep the ordinary per-dispatch fail-closed verdict.
    return { verdict: { kind: "unreadable", source: "queue", error: error instanceof Error ? error.message : String(error) } };
  }
  const canPass = queued ? await canExpeditePastWip(queued, plan, deps) : false;
  const verdict = checkDispatchGovernors({
    ...deps,
    checkQueueGovernor: () => {
      if (!queued || !canPass) return queued;
      governor = queued;
      return undefined;
    },
  }, dailyCostCeilingUsd);
  return { verdict, governor };
}

/** W1-T7720 — the stop detail of a SUSTAINED unreadable memory reading: the source, the streak age, and
 *  the derived bound in force with its basis. */
function memoryUnreadableDetail(hold: MemoryReadHold, tail: string): string {
  return `memory ${hold.source} unreadable for ${hold.ageMs} ms, past the ${Math.round(hold.boundMs)} ms sustained bound (${hold.basis}): ${hold.error} — ${tail}`;
}

/** W1-T5482 — the stop of a lane pass whose EVERY lane `verdict` refused at admission: the gate that
 *  held, its reading worded as the pass-level checks word it. An unreadable reading is the deferral
 *  of the gate it came from, with the error kept in the detail. */
function allLanesHeldStop(verdict: DispatchGovernorVerdict): { stopReason: StopReason; stopDetail: string } {
  const tail = "every lane deferred by a governor re-checked at dispatch";
  switch (verdict.kind) {
    case "cost":
      return {
        stopReason: "cost_governor_deferred",
        stopDetail: `$${verdict.result.observedDayCostUsd.toFixed(2)} spent today at/over the $${verdict.result.ceilingUsd.toFixed(2)} daily ceiling — ${tail}`,
      };
    case "queue":
      return {
        stopReason: "queue_governor_deferred",
        stopDetail: `${verdict.result.observedOpenCount} open PRs at/over the ${verdict.result.wipLimit} WIP limit — ${tail}`,
      };
    case "memory":
      return {
        stopReason: "memory_governor_deferred",
        stopDetail: `${verdict.result.observedAvailableMib} MiB available below the ${verdict.result.floorMib} MiB memory floor — ${tail}`,
      };
    case "memory_unreadable":
      return { stopReason: "memory_governor_deferred", stopDetail: memoryUnreadableDetail(verdict.hold, tail) };
    case "quiet_hours":
      return {
        stopReason: "quiet_hours_deferred",
        stopDetail: `quiet hours hold${verdict.result.detail ? `: ${verdict.result.detail}` : ""} — ${tail}`,
      };
    case "unreadable":
      return {
        stopReason: verdict.source === "cost" ? "cost_governor_deferred" : "queue_governor_deferred",
        stopDetail: `${verdict.source} governor reading unreadable (${verdict.error}) — failing closed, ${tail}`,
      };
  }
}

/** The concurrent-lane pass loop (W1-T172), entered only via {@link runDrain} when
 *  `opts.laneCount >= 2`. Each pass: the same per-tick checks as the single-lane loop → this pass's
 *  lane BUDGET ({@link laneDispatchBudget}) → up to `budget` candidates from {@link
 *  runnableCandidates}, applying the EXACT per-task guards the single-lane path applies → partitioned
 *  for `files:` overlap across the co-dispatched set → the survivors run concurrently.
 *  INVARIANT: `Promise.allSettled`, never `Promise.all`, whose first rejection would abort every
 *  sibling still in flight. LANE-LOCAL BLOCK SEMANTICS: one lane's block or throw never halts,
 *  cancels or races ahead of its siblings, and every result is recorded before the pass decides. On
 *  any block or lane failure the WHOLE drain stops afterward, at pass granularity. */
async function runDrainLanes(plan: Plan, deps: DrainDeps, opts: DrainOpts): Promise<DrainSummary> {
  // W1-T3216: same once-per-pass release read as runDrain; never move ledger I/O into a filter.
  const releasedIds = resolveReleasedIds(deps, plan);
  const laneCount = Math.max(1, opts.laneCount ?? 1);
  const max = opts.max ?? DEFAULT_MAX;
  const log = deps.log ?? (() => {});
  const logBackoff = createOpenPrBuildBackoffLogger(log);
  const passedOverStates = new Map<string, string>();
  const onPassedOver: NonNullable<NextRunnableOpts["onPassedOver"]> = (task, detail) => {
    const key = passedOverStateKey(detail);
    if (passedOverStates.get(task.id) === key) return;
    log("dispatch.passed_over", { task: task.id, priority: task.priority ?? null, site: "drain",
      passed_for: detail.passedFor, holders: detail.holders });
    passedOverStates.set(task.id, key);
  };
  const attempted: string[] = [];
  const merged: string[] = [];
  /** Non-merged, non-halting outcomes (NON_HALTING_VERDICTS) — recorded, never credited. */
  const continued: NonNullable<DrainSummary["continued"]> = [];
  /** The same ids as a set — the selection guard's input, so a continued task is never re-offered. */
  const continuedIds = new Set<string>();
  let costUsd = 0;
  /** How many candidates the CURRENT pass declined as indeterminate — a gateway that could not
   *  ANSWER, never a task that is genuinely ineligible. Counted so the terminal can say why it
   *  stopped: a throttled gateway and an empty frontier both end in `no_runnable`. */
  let indeterminateDeclines = 0;
  // Same escalation-dedup contract as the single-lane loop: bounds the CALLBACK to this drain's
  // first observation of each tripped id, across every pass.
  const circuitEscalated = new Set<string>();
  // W1-T4818: one `dispatch.record_task_routed` line per record task per run, not one per pass.
  const routedRecordTasks = new Set<string>();
  const routedOperatorBuilds = new Set<string>(); // W1-T5351: same once-per-run discipline.
  // Lifetime pressure is a sensor, not a terminal refusal. Keep one task per pass and hand the
  // bounded set to the adaptive router after the pass so a judge/proposal failure cannot block a
  // healthy sibling or leave a half-written escalation behind.
  const lifetimePressureTasks = new Map<string, Task>();
  const flushLifetimePressure = async (): Promise<void> => {
    if (lifetimePressureTasks.size === 0 || deps.onLifetimePressure === undefined) return;
    const tasks = [...lifetimePressureTasks.values()];
    lifetimePressureTasks.clear();
    try {
      await deps.onLifetimePressure(tasks);
    } catch (error) {
      log("dispatch.lifetime_pressure.failed", {
        tasks: tasks.map((task) => task.id),
        error: String(error),
      });
    }
  };
  // W1-T290: the same bounded-degraded ceiling as the single-lane loop. BOTH sites carry it, or the
  // `--lanes` path stays the latent fail-open this task closes.
  let consecutiveUnreadable = 0;
  const headroomEnabled = opts.headroomEnabled ?? true;
  const unreadableDegradedLimit = opts.unreadableDegradedLimit ?? UNREADABLE_DEGRADED_LIMIT;

  const summary = (stopReason: StopReason, stopDetail?: string, failure?: { reason: unknown }): DrainSummary => {
    // `indeterminateDeclines` is emitted ALWAYS, including as 0. Omitting it when zero would put
    // the ambiguity straight back — absent would mean either "nothing was indeterminate" or "this
    // build does not count". An explicit 0 states that the frontier was READ and found empty.
    const s: DrainSummary = { attempted, merged, continued, stopReason, stopDetail, indeterminateDeclines, costUsd, resumeCommand: resumeCommand(opts) };
    if (failure !== undefined) Object.defineProperty(s, "error", { value: failure.reason, enumerable: false });
    // Exception identity is a caller-only value: never serialize arbitrary command/error
    // properties into the durable ledger. The existing human stop detail remains its report.
    const summaryFields: Record<string, unknown> = { ...s };
    delete summaryFields.error;
    try { log("drain.summary", summaryFields); }
    catch (error) {
      // A failed fatal reporter cannot replace the original reason with a new logger exception.
      // Without an already-owned fatal reason, preserve the logger's legacy throw.
      if (failure === undefined) throw error;
    }
    return s;
  };

  // W1-T916/W1-T3722 — read once for the initial selection, then refresh after a non-merged
  // dispatch. A run can open its PR after this snapshot and before the next selection; retaining
  // the old set across that boundary recreates the stale-absent duplicate-build window.
  let pushedRunBranches: ReadonlySet<string> | undefined;
  let pushedRunRefs: readonly PushedRunRef[] = [];
  let closedUnmergedRunBranches: ReadonlySet<string> | undefined;
  // W1-T4002: the exception's own evidence, re-read alongside the branch sweep above so a receipt
  // never outlives the pass that proved it.
  let planOnlyReceipts: readonly PlanOnlyRunBranchReceipt[] = [];
  let orphanEvidence: OrphanRunBranchEvidence | undefined;
  const reportedRunBranchReleases = new Set<string>();
  const refreshRunBranchState = (): void => {
    const raw = deps.readPushedRunBranches?.();
    pushedRunBranches = raw !== undefined ? runBranchTaskIds(raw) : undefined;
    pushedRunRefs = raw !== undefined ? parsePushedRunRefs(raw) : [];
    closedUnmergedRunBranches = deps.readClosedRunBranchPrs
      ? closedUnmergedRunBranchRefs(deps.readClosedRunBranchPrs())
      : undefined;
    planOnlyReceipts = deps.readPlanOnlyRunBranchReceipts?.() ?? [];
    orphanEvidence = deps.readOrphanRunBranchEvidence?.();
  };
  refreshRunBranchState();
  while (attempted.length < max) {
    const stopped = deps.checkStop?.();
    if (stopped) {
      log("drain.stop", { detail: stopped });
      return summary("stopped", stopped);
    }
    const paused = deps.checkPause?.();
    if (paused) {
      log("drain.pause", { detail: paused });
      return summary("paused", paused);
    }

    const isMerged = deps.refreshMerged();
    if (opts.until && isMerged(opts.until)) return summary("until_reached", opts.until);

    if (deps.readUsage) {
      const snap = await deps.readUsage();
      const over = snap ? headroomExhausted(snap, opts.headroomLimitPct) : null;
      if (over) {
        log("drain.headroom", { window: over.window, percent_used: over.percentUsed, resets_at: over.resetsAt });
        return summary("headroom_exhausted", `${over.window} at ${over.percentUsed}% — resets ${over.resetsAt}`);
      }
      if (snap) {
        consecutiveUnreadable = 0;
      } else if (headroomEnabled) {
        consecutiveUnreadable++;
        if (consecutiveUnreadable > unreadableDegradedLimit) {
          log("drain.headroom.degraded", {
            consecutive_unreadable: consecutiveUnreadable,
            degraded_limit: unreadableDegradedLimit,
            note: "usage probe failed beyond the bounded allowance — stopping, not dispatching; see usage.probe_failed for the stage",
          });
          return summary(
            "headroom_degraded",
            headroomDegradedDetail(consecutiveUnreadable, unreadableDegradedLimit),
          );
        }
        log("drain.headroom.unavailable", {
          consecutive_unreadable: consecutiveUnreadable,
          degraded_limit: unreadableDegradedLimit,
          note: "usage probe failed — bounded degraded-mode allowance, still dispatching; see usage.probe_failed for the stage",
        });
      } else {
        // GOVERNOR DISABLED — see the single-lane loop's identical branch.
        consecutiveUnreadable = 0;
      }
    }

    // DAILY COST CEILING (W1-T317) — see the single-lane loop's identical branch above.
    const costRead = readPassGovernor("cost", () => deps.checkCostGovernor?.(), log);
    if (costRead.kind === "unreadable") return summary(costRead.stopReason, costRead.stopDetail);
    const costGoverned = costRead.result;
    if (costGoverned) {
      log("drain.cost_governor", {
        observed_day_cost_usd: costGoverned.observedDayCostUsd,
        daily_cost_ceiling_usd: costGoverned.ceilingUsd,
      });
      return summary(
        "cost_governor_deferred",
        `$${costGoverned.observedDayCostUsd.toFixed(2)} spent today at/over the $${costGoverned.ceilingUsd.toFixed(2)} daily ceiling — new dispatch deferred`,
      );
    }

    // QUEUE GOVERNOR / WIP CEILING (W1-T321) — see the single-lane loop's identical branch. Distinct
    // from `openPrCount`/`laneDispatchBudget` below, which only SIZES this pass; this stops it.
    const queueRead = readPassGovernor("queue", () => deps.checkQueueGovernor?.(), log);
    if (queueRead.kind === "unreadable") return summary(queueRead.stopReason, queueRead.stopDetail);
    const queueGoverned = queueRead.result;
    if (queueGoverned && !(await canExpeditePastWip(queueGoverned, plan, deps))) {
      return summary("queue_governor_deferred", queueHeldStop(queueGoverned, log));
    }

    const openCount = deps.openPrCount?.();
    const queueAdmission = deps.readQueueAdmission?.();
    const openPrBackoff = { boardOpenPrCount: deps.boardOpenPrCount?.(), policy: opts.buildBackoff };
    const backoff = laneBudgetBackoff({ laneCount, openPrBackoff });
    logBackoff(backoff, opts.buildBackoff);
    // An expedite admitted past the WIP hold (`queueGoverned`) keeps its one lane, as it does past the WIP limit.
    const budget = queueGoverned ? 1 : laneDispatchBudget({ laneCount, wipLimit: opts.wipLimit, openPrCount: openCount, queueAdmission, openPrBackoff });
    const passSize = Math.min(budget, max - attempted.length);
    if (passSize <= 0 && !queueGoverned && backoff?.laneCeiling === 0) {
      return summary("wip_deferred", `${backoff.openPrCount} open PRs at/over the ${opts.buildBackoff!.stopOpenPrs}-PR build stop — no new builds`);
    }
    if (passSize <= 0) {
      log("dispatch.wip_deferred", {
        lane_count: laneCount,
        wip_limit: opts.wipLimit ?? null,
        observed_open_count: openCount ?? null,
        ...wipDeferredAdmissionFields(queueAdmission),
      });
      return summary(
        "wip_deferred",
        `governor at ${openCount ?? "?"}/${opts.wipLimit ?? "?"} open PRs — no lane headroom this pass`,
      );
    }

    const currentPushedRunBranches = pushedRunBranches;
    const currentClosedUnmergedRunBranches = closedUnmergedRunBranches;
    const currentPushedRunRefs = pushedRunRefs;
    const currentPlanOnlyReceipts = planOnlyReceipts;
    const currentOrphanEvidence = orphanEvidence;
    // W1-T5719: the candidates' live PR states are read CONCURRENTLY and OFF THE LOOP, each bounded,
    // BEFORE the synchronous selectors rank anything; a timed-out read is unknown, as a failed one is.
    const prefetchedLive = deps.readLiveState
      ? await prefetchLiveStates(plan, isMerged, deps.isOpenPr, deps.readLiveState, deps.liveStateTimeoutMs)
      : undefined;
    const skipOpts: NextRunnableOpts = {
      onPassedOver,
      beginSelectionPass: deps.beginSelectionPass,
      clock: deps.clock,
      readPrecondition: deps.readPrecondition,
      inputAnswer: deps.inputAnswer,
      onPreconditionUnmet: (task, unmet) => log("dispatch.precondition_unmet", { task: task.id, ...unmet }),
      dispatchValueContext: deps.buildDispatchValueContext?.(plan, isMerged),
      // W1-T3216: the released set, resolved once per pass above — forwarded at BOTH skipOpts
      // sites so the single-lane and multi-lane passes cannot answer the same task differently.
      releasedIds,
      isOpenPr: deps.isOpenPr,
      isCreditIndeterminate: deps.isCreditIndeterminate,
      // W1-T2397: forwarded at BOTH `skipOpts` sites, so the single-lane and multi-lane passes
      // observe identically — the same reason `observedByTask` is carried at both.
      openSiblingBuildFor: deps.openSiblingBuildFor,
      onOpenSiblingBuild: deps.onOpenSiblingBuild,
      // W1-T2286: the SAME map handed to `partitionByFileOverlap` below — see
      // `DrainDeps.observedByTask` for why the pack step and the real partition must not disagree.
      observedByTask: deps.observedByTask,
      // W1-T916/W1-T3722: the current selection's branch state is already read above this loop
      // (and refreshed after non-merged work), so this closure is a set-membership test and never
      // a per-candidate round trip. W1-T1207: a branch keeps blocking unless its PR is CLOSED AND
      // UNMERGED. With no reader injected both are undefined and the old behavior is unchanged.
      // W1-T4002: `stillBlockedByPushedRunBranch` folds in the plan-only exception — see its own
      // doc for why this is the ONE decision both selection loops make.
      ...(currentPushedRunBranches
        ? {
            hasPushedRunBranch: (id: string) => {
              const stillBlocked = stillBlockedByPushedRunBranch(
                id,
                currentPushedRunBranches,
                currentClosedUnmergedRunBranches,
                currentPushedRunRefs,
                currentPlanOnlyReceipts,
                currentOrphanEvidence,
              );
              if (!stillBlocked) {
                const refsForTask = currentPushedRunRefs.filter((r) => r.taskId === id);
                if (refsForTask.length > 0) logPlanOnlyRunBranchException(log, id, refsForTask, currentPlanOnlyReceipts, currentOrphanEvidence, reportedRunBranchReleases);
              }
              return stillBlocked;
            },
            // RIDES THE EXISTING ROW (W1-T534): `dispatch.skipped` with its own reason, never a new
            // step. The task is not marked done and burns no strike — it is offered again once the
            // branch is gone, so this is a skip and never a terminal state.
            onSkipRunBranch: (t: Task) =>
              log("dispatch.skipped", { task: t.id, reason: "run-branch-already-pushed" }),
          }
        : {}),
      onSkip: (t, prNumber) => log("dispatch.skipped", { task: t.id, reason: "open-pr", pr_number: prNumber }),
      readLiveState: prefetchedLive
        ? (taskId, prNumber) => {
            const state = prefetchedLive.read(taskId, prNumber);
            if (state === undefined) {
              log("dispatch.live_state_indeterminate", {
                task: taskId,
                pr_number: prNumber,
                ...(prefetchedLive.timedOut.has(taskId) ? { timed_out: true } : {}),
              });
            }
            return state;
          }
        : undefined,
      onStoodDown: (t, prNumber, state) =>
        log("dispatch.stood_down", { task: t.id, pr_number: prNumber, state, reason: "cached in-flight read was stale" }),
      // W1-T1035: the fresh MERGED read ALSO credits this task — the credit projection was simply
      // behind. Ledgered under its own step, alongside `dispatch.stood_down`, so an operator can
      // tell "stood down, still runnable" from "stood down, now excluded".
      isLiveMergeCredited: deps.isLiveMergeCredited,
      onStaleCreditExcluded: (t, prNumber, state) =>
        log("dispatch.stale_credit_excluded", {
          task: t.id,
          pr_number: prNumber,
          state,
          reason: "credit projection was stale — the live merge already credits this task",
        }),
      isIndeterminate: deps.isIndeterminate,
      isIndependentFailureBlocked: deps.isIndependentFailureBlocked,
      onIndeterminate: (t) => {
        log("dispatch.indeterminate", { task: t.id, ...deps.breakerDetail?.(t.id) });
        // COUNTED, not merely logged. This ledger line has always existed; what did not exist was
        // any way for the TERMINAL to say the frontier was unreadable rather than empty.
        indeterminateDeclines++;
        deps.onIndeterminate?.(t);
      },
      isCircuitTripped: deps.isCircuitTripped,
      onCircuitBreak: (t) => {
        log("dispatch.circuit_broken", { task: t.id, ...deps.breakerDetail?.(t.id) });
        if (!circuitEscalated.has(t.id)) {
          circuitEscalated.add(t.id);
          deps.onCircuitBreak?.(t);
        }
      },
      onRecordTaskRouted: recordTaskRoutedLogger(routedRecordTasks, log),
      onOperatorBuildRouted: operatorBuildRoutedLogger(routedOperatorBuilds, log),
      isLifetimeCapExceeded: deps.isLifetimeCapExceeded,
      onLifetimeCapExceeded: (t) => {
        log("dispatch.lifetime_pressure", { task: t.id });
        if (!lifetimePressureTasks.has(t.id)) {
          lifetimePressureTasks.set(t.id, t);
          // Preserve the legacy telemetry callback for callers that only observe the sensor.
          deps.onLifetimeCapExceeded?.(t);
        }
      },
      onLifetimePressure: (t) => lifetimePressureTasks.set(t.id, t),
      // PARITY WITH THE SINGLE-LANE LOOP: a task this drain already continued past is never
      // re-offered on a later pass. Wiring one loop and not the other is exactly the drift hazard.
      excludeIds: continuedIds,
      expeditesOnly: queueGoverned !== undefined,
    };

    // RESET PER SELECTION, NOT ACCUMULATED. `onIndeterminate` fires only from the selection call
    // below, and the terminal's question is about the pass that actually GAVE UP, not a gateway
    // hiccup three passes ago that has since cleared.
    indeterminateDeclines = 0;
    // W1-T12127: a curated selection overrides the natural scan on the lane path too.
    const candidates = opts.curated
      ? curatedCandidates(plan, opts.curated, attempted, isMerged, passSize, skipOpts)
      : runnableCandidates(plan, isMerged, passSize, skipOpts);
    for (const task of candidates) passedOverStates.delete(task.id);
    for (const id of passedOverStates.keys()) if (!plan.byId.has(id)) passedOverStates.delete(id);
    if (candidates.length === 0) {
      await flushLifetimePressure();
      if (queueGoverned) return summary("queue_governor_deferred", queueHeldStop(queueGoverned, log));
      return summary("no_runnable", noRunnableDetail({ indeterminate: indeterminateDeclines }));
    }

    // PRE-DISPATCH OVERLAP CHECK (W1-T171), across the co-dispatched set: a deferred task is absent
    // from THIS pass and re-considered next tick, by which point the task it collided with is merged
    // or has an open PR the in-flight guard excludes. Self-resolving. W1-T2286: `deps.observedByTask`
    // is passed EXPLICITLY rather than relying on `partitionByFileOverlap`'s default parameter.
    const partition = partitionByFileOverlap(candidates, deps.observedByTask ?? NO_OBSERVED_SCOPE);
    for (const d of partition.serialized) log("dispatch.serialized", serializedLedgerPayload(d));
    const dispatchSet = partition.dispatch;

    // W1-T342: fresh governor read per lane in SEQUENTIAL admission. TRAP: map callbacks all read
    // in one event-loop tick. Concurrent lanes cannot see each other's spend; this catches other
    // writers and newly unreadable readings. INVARIANT: refusal stops admission, never admitted lanes.
    const admitted: Task[] = [];
    let expediteGovernor: QueueGovernorResult | undefined;
    let refusal: DispatchGovernorVerdict | undefined;
    for (const t of dispatchSet) {
      const start = queueGoverned ? await checkExpeditedStart(plan, deps) : undefined;
      const verdict = start ? start.verdict : checkDispatchGovernors(deps, undefined);
      if (verdict) {
        refusal = verdict;
        // Distinguish partial admission from pass-level cost/queue refusal.
        log("dispatch.lane_governed", {
          task: t.id,
          admitted: admitted.length,
          of: dispatchSet.length,
          lane_count: laneCount,
          ...governorDeferPayload(verdict),
        });
        break;
      }
      expediteGovernor = start?.governor;
      admitted.push(t);
    }
    // W1-T5482: all lanes refused means governor deferral, never no_runnable; name the actual gate.
    if (admitted.length === 0 && refusal) {
      await flushLifetimePressure();
      const held = allLanesHeldStop(refusal);
      return summary(held.stopReason, held.stopDetail);
    }

    const started: Task[] = [];
    const work: Array<Promise<void>> = [];
    const settled: PromiseSettledResult<RunResult>[] = [];
    const dispatchState: { fault?: { taskId?: string; phase: string; reason: unknown } } = {};
    const rememberFault = (taskId: string | undefined, phase: string, reason: unknown): void => {
      dispatchState.fault ??= { taskId, phase, reason };
    };
    // Once workers are owned, telemetry failures are fatal pass outcomes, not exits that skip
    // sibling settlement/accounting. Keep the first original reason, never a synthetic run result.
    const settledLog = (step: string, extra: Record<string, unknown>, taskId?: string): void => {
      try { log(step, extra); }
      catch (reason) { /* Retain the reporting failure for the caller after sibling accounting. */ rememberFault(taskId, step, reason); }
    };
    let newBuildRefusal: NewBuildReservationVerdict | undefined;
    for (const t of admitted) {
      let phase = "admit";
      try {
        // Fresh for EACH actual start, even if an earlier runOne synchronously publishes a hold.
        const reservation = checkNewBuildReservation(deps, t);
        if (reservation) {
          newBuildRefusal ??= reservation;
          log("dispatch.new_build_held", { task: t.id, ...newBuildReservationPayload(reservation) });
          continue;
        }
        phase = "start";
        const runOne = deps.runOne;
        let run: Promise<RunResult>;
        try { run = expediteGovernor ? runExpeditedPastWip(deps.log!, t, expediteGovernor, () => runOne.call(deps, t.id)) : runOne.call(deps, t.id); }
        catch (reason) { /* A synchronous worker throw is a rejected actual settlement, never success. */ run = Promise.reject(reason); }
        const index = work.length;
        // Attach BOTH handlers immediately after the real invocation, before any bookkeeping or
        // logging can throw. Retain the rejection itself for the existing lane classifiers below.
        work.push(Promise.resolve(run).then(
          (value) => { settled[index] = { status: "fulfilled", value }; },
          (reason: unknown) => { settled[index] = { status: "rejected", reason }; },
        ));
        started.push(t);
        attempted.push(t.id);
        phase = "onStarted";
        log("drain.iteration", { task: t.id, attempted: attempted.length, max, lane: true });
      } catch (reason) {
        rememberFault(t.id, phase, reason);
        break; // Close NEW starts, but never abandon an actually invoked sibling.
      }
    }
    if (started.length === 0 && newBuildRefusal && dispatchState.fault === undefined) {
      await flushLifetimePressure();
      return summary("new_build_deferred", newBuildRefusal.reason);
    }
    if (started.length > 0) settledLog("dispatch.concurrent_set", { tasks: started.map((t) => t.id), lane_count: laneCount });
    // Settle accepted siblings before reporting either their outcome or a partial admission hold.
    await Promise.allSettled(work);
    // Pair dispatch.concurrent_set BEFORE classification's early returns; allSettled never rejects.
    settledLog("dispatch.settled_set", settledSetPayload(started, settled, laneCount));
    try { await flushLifetimePressure(); }
    catch (reason) { /* Retain lifetime-pressure failure for the error summary. */ rememberFault(undefined, "lifetime_pressure", reason); }

    let blocked: { taskId: string; result: RunResult } | undefined;
    let failure: { taskId: string; message: string; reason: unknown } | undefined;
    for (let i = 0; i < started.length; i++) {
      const t = started[i];
      const outcome = settled[i];
      if (outcome.status === "rejected") {
        const message = String((outcome.reason as Error)?.message ?? outcome.reason);
        if (isWorktreeNodeModulesRefusal(outcome.reason)) {
          // W1-T4193: a DEFERRAL of this lane — the same continued/never-re-offered shape a non-halting verdict takes,
          // riding the existing `drain.continued` row. Nothing was spent and nothing is credited.
          continued.push({ taskId: t.id, verdict: outcome.reason.reasonClass });
          continuedIds.add(t.id);
          settledLog("drain.continued", { task: t.id, verdict: outcome.reason.reasonClass, reason: message }, t.id);
          continue;
        }
        // W1-T5344: one task's delivery failure ends THIS lane only — continued, never re-offered this
        // drain, never the whole drain's `error` — the same arm, through the same classifier, as the daemon.
        const delivery = laneDeliveryFailure(outcome.reason);
        if (delivery) {
          continued.push({ taskId: t.id, verdict: "lane_failed" });
          continuedIds.add(t.id);
          settledLog("drain.lane_failed", laneFailedRow(t.id, delivery), t.id);
          continue;
        }
        settledLog("drain.lane_error", { task: t.id, message }, t.id);
        if (!failure) failure = { taskId: t.id, message, reason: outcome.reason }; // first-observed wins the summary detail
        continue;
      }
      const result = outcome.value;
      costUsd += result.costUsd;
      if (haltsDrain(result)) {
        // STOP-ON-BLOCK, at pass granularity — LANE-LOCAL: this task took its
        // normal blocked path; it never touched a sibling still in flight.
        settledLog("drain.blocked", { task: t.id, verdict: result.verdict, pr_url: result.prUrl }, t.id);
        if (!blocked) blocked = { taskId: t.id, result };
        continue;
      }
      if (!result.merged) {
        // CONTINUED, NOT CREDITED — the same rule the single-lane loop applies, through the SAME
        // predicate, so the two paths can never disagree about what halts.
        continued.push({ taskId: t.id, verdict: result.verdict, prUrl: result.prUrl });
        continuedIds.add(t.id);
        settledLog("drain.continued", { task: t.id, verdict: result.verdict, pr_url: result.prUrl }, t.id);
        refreshRunBranchState();
        continue;
      }
      merged.push(t.id);
    }

    if (dispatchState.fault !== undefined) {
      const { taskId, phase, reason } = dispatchState.fault;
      return summary("error", `${taskId ?? "dispatch"}: ${phase}: ${String((reason as Error)?.message ?? reason)}`, dispatchState.fault);
    }
    if (failure) return summary("error", `${failure.taskId}: ${failure.message}`, failure);
    if (blocked) {
      const r = blocked.result;
      return summary("blocked", `${blocked.taskId} → ${r.verdict}${r.prUrl ? ` (${r.prUrl})` : ""}`);
    }
    if (opts.until && merged.includes(opts.until)) return summary("until_reached", opts.until);
    if (newBuildRefusal && attempted.length < max) return summary("new_build_deferred", newBuildRefusal.reason);
  }
  return summary("max_reached", `${max} task(s)`);
}

/** W1-T10799: the types of ONE bounded native job for a managed target, owned beside the drain that runs it. */
export type TargetJobStatus = "queued" | "admitted" | "ended" | "refused";
/** The durable record of ONE job, keyed by the kick origin `ProductBuildService` mints for the request. */
export interface TargetJobRecord {
  origin: string; taskId: string; repo: string; status: TargetJobStatus;
  /** How many times the drain was entered for this job; a replay never raises it past a dispatch that happened. */
  attempts: number; updatedAt: string; reason?: string; stopReason?: string;
  owner?: string; planRevision?: string; runId?: string;
}
/** `unreadable` is its own state: a record this process cannot read is never "no job", so it can never respend. */
export type TargetJobRead = { state: "found"; record: TargetJobRecord } | { state: "absent" } | { state: "unreadable" };
/** Who may run a target repository's task: this daemon natively, its own live instance, or nobody. */
export type TargetJobAdmission =
  | { state: "native"; owner: string } | { state: "own_instance"; instance: string } | { state: "not_enrolled" } | { state: "unreadable" };
