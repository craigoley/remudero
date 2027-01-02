/**
 * lib/ledger-cold-readers.ts — W1-T16506: what every ledger archive reader does with cold archives.
 *
 * One registry row per (file, enclosing function) in `src/` or `scripts/` that names a union reader entry point or
 * `ledgerRotationEntries` outside `ledger-union.ts`. The census reads source text only and changes no reader.
 * It names a function by {@link enclosingSiteName}, so reads under one name share a row: declare the worst of them.
 * A reference counts as a call, so a reader passed as a default seam is declared too.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { enclosingSiteName } from "./worktree-sites.js";

/** `never-reaches`: no cold archive can be in what it reads. `refuses`: it sees a cold exclusion and does not act as if
 *  the read were whole. `fetches`: it reads cold archives back. `full-history`: a move would drop rows it reads today. */
export const LEDGER_COLD_VALUES = ["never-reaches", "refuses", "fetches", "full-history"] as const;
export type LedgerColdValue = (typeof LEDGER_COLD_VALUES)[number];

export interface LedgerColdReaderRow {
  file: string;
  /** The {@link enclosingSiteName} of the read; empty when no name stands above it. */
  site: string;
  cold: LedgerColdValue;
  reason: string;
}

const LIVE_ONLY = "reads the live file only: it selects no rotation";
const STAT_ONLY = "only lists and stats the local archives, for a cache key: it opens none and loses no row";
const UNION_READ = "reads archived rows through the union without acting on coldExcluded, and no floor keeps its window hot";
const READ_PORT = "hands a union reader on as its read port, without acting on coldExcluded";
const OWN_LISTING = "lists the local archives itself, so a moved one is silently absent and no coldExcluded reaches it";
const LISTING_AND_READ = "lists and reads the local archives without acting on coldExcluded";

/** One row per site: `sites` maps a file to its space-separated site names, `(module)` naming the empty one. */
function declare(cold: LedgerColdValue, reason: string, sites: Record<string, string>): LedgerColdReaderRow[] {
  return Object.entries(sites).flatMap(([file, names]) =>
    names.split(" ").map((site) => ({ file, site: site === "(module)" ? "" : site, cold, reason })));
}

/** Where a reader is declared. The census names it, and the pre-open repair looks for it in the failure. */
export const LEDGER_COLD_READERS_FILE = "src/lib/ledger-cold-readers.ts";

export const LEDGER_COLD_READER_REGISTRY: readonly LedgerColdReaderRow[] = [
  { file: "scripts/box-cost-report.ts", site: "boxCostReport", cold: "refuses",
    reason: "onColdExcluded marks the read incomplete, so the report throws instead of printing partial window aggregates" },
  { file: "src/lib/docs-gardener.ts", site: "docsGardenPass", cold: "refuses",
    reason: "reads the current UTC day, and records an unreadable day instead of scanning when that read is incomplete" },
  { file: "src/lib/benchmark-aa.ts", site: "recordAaNoiseFloor", cold: "full-history",
    reason: "reads the routing experiments' whole window for the weekly noise floor, with no cold check" },
  { file: "src/lib/now-view.ts", site: "rotationRecords", cold: "full-history",
    reason: "reads recurrence rows since the earliest active snooze from local archives without checking coldExcluded" },
  { file: "src/lib/operator-interventions.ts", site: "readInterventionShareRows", cold: "refuses",
    reason: "shareRowsReadable refuses a read with coldExcluded, so the board line says unknown" },
  { file: "src/lib/operator-interventions.ts", site: "createShareHistory", cold: "refuses",
    reason: "shareRowsReadable refuses a read with coldExcluded, so the day's share is not published" },
  { file: "src/cli/commands/review.ts", site: "proofReuseAgreementHistory", cold: "refuses",
    reason: "a cold archive in the listing empties the history, so every proof is audited" },
  { file: "src/lib/view-retirement-gate.ts", site: "startViewRetirementGate", cold: "refuses",
    reason: "onColdExcluded reports unknown when excluded history overlaps the seven-day window or its extent is unreadable" },
  { file: "src/lib/dispatch-claim.ts", site: "ownRunIdsSince", cold: "refuses",
    reason: "onColdExcluded marks the read unread, and it throws" },
  { file: "src/lib/worker-provider.ts", site: "applyClaudeRefusalHold", cold: "refuses",
    reason: "an unread archive makes refusal history incomplete, so Claude capacity is unreadable" },
  { file: "src/lib/worker-provider.ts", site: "readPipelineValueRows", cold: "full-history",
    reason: "reads the last week's routing result rows with no cold check; a moved archive only leaves the shadow choice unweighted" },
  { file: "src/lib/fix-routing-learner.ts", site: "onAcceptedRecord", cold: "full-history",
    reason: "the dispatch history and evidence reads: every archive, however old the dispatch, with no cold check" },
  { file: "src/lib/host-alarm-rows.ts", site: "readBackupRows", cold: "refuses",
    reason: "the host-resource garden refuses to clear the alarm when coldExcluded is set" },
  { file: "src/lib/host-alarm-rows.ts", site: "readAcrLoginRows", cold: "refuses",
    reason: "the host-resource garden refuses to clear the alarm when coldExcluded is set" },
  { file: "src/lib/ledger-compact.ts", site: "selectLedgerCompactionSources", cold: "full-history",
    reason: "compaction selects from the local archives, so a moved one drops out of its input" },
  { file: "src/lib/ledger-compact.ts", site: "compactWindow", cold: "full-history",
    reason: "compaction selects from the local archives, so a moved one drops out of its input" },
  { file: "src/lib/ledger-evidence.ts", site: "recordedLedgerSteps", cold: "full-history",
    reason: "lists the local archives for their step names, so a moved archive's steps would vanish" },
  { file: "src/lib/ledger-projector.ts", site: "listRotations", cold: "full-history",
    reason: "the projector forgets an archive that leaves the listing, so a move would drop its rows" },
  { file: "src/lib/plan-gardener.ts", site: "record", cold: "refuses",
    reason: "onColdExcluded holds the census, so the day is not recorded" },
  { file: "src/lib/plain-language-gardener.ts", site: "readSessions", cold: "full-history",
    reason: "counts 30 days of worker.assignment rows with no cold check, so a moved archive lowers the count" },
  { file: "src/lib/progress-watchdog-drain-memo.ts", site: "nowMs", cold: "full-history",
    reason: "progress watchdog: reads every archive for drain rows, with no cold check" },
  { file: "src/lib/review.ts", site: "priorPostedReviewRow", cold: "full-history",
    reason: "review gate: streams every archive for the newest posted verdict, with no cold check" },
  { file: "src/lib/review.ts", site: "priorHeadReviewRows", cold: "full-history",
    reason: "review claim gate: reads every archive for an earlier head's review rows, with no cold check" },
  { file: "src/lib/review.ts", site: "terminalReviewPostedRowExists", cold: "full-history",
    reason: "review outbox drain: streams every archive for a posted row of one input, so a drain writes its row once; no cold check" },
  { file: "src/lib/serve-policy-convergence.ts", site: "serveLastRestartMsFromLedger", cold: "full-history",
    reason: "serve policy gate: a rotation window with no floor under it, and no cold check" },
  { file: "src/lib/serve-policy-convergence.ts", site: "readFileSync", cold: "full-history",
    reason: "serve policy gate: a rotation window with no floor under it, and no cold check" },
  { file: "src/lib/serve-policy-convergence.ts", site: "readServeHandoffLedgerUnion", cold: "full-history",
    reason: "serve policy gate: reads the supervisor's handoff rows over the deadline's rotation window, with no cold check; an unread ledger leaves the deadline deciding" },
  { file: "src/log-request-child.ts", site: "oneRead", cold: "refuses",
    reason: "onColdExcluded makes the answer report the count as incomplete" },
  { file: "src/run-task.ts", site: "auditedLifetimeTalliesFromArchives", cold: "refuses",
    reason: "reads through auditLedgerUnion and keeps no history when it is not ok; its slice path is declared in sweep.ts" },
  { file: "src/run-task.ts", site: "unreadStateRefusal", cold: "refuses",
    reason: "a cold index that is unreadable or reaches the last day is no evidence of a gone daemon, so the release goes ahead" },
  { file: "src/lib/sweep.ts", site: "admitRejudgeProofAmendment", cold: "refuses",
    reason: "refuseIncomplete keeps a cold-excluded proposal history from authorizing auto-resolution" },
  ...declare("never-reaches", LIVE_ONLY, {
    "src/cli/commands/review.ts": "fetchLifecycle withdrawArmIfVerdictRefusesAsync reviewClaimLost keptVerdictPosted claimedReviewSpan " +
      "untasked unjudgedPassHold",
    "src/lib/fix-routing-learner.ts": "readEvidence readDispatchHistory",
    "src/lib/review.ts": "readLiveLedgerRecords measuredReviewMedianMs",
    "src/lib/task-dispatch-hold.ts": "emitterRecordsPlanOnlyFiling",
  }),
  ...declare("never-reaches", STAT_ONLY, {
    "src/lib/ci-friction-gardener.ts": "cheapFingerprint",
    "src/lib/flow-remedy-gardener.ts": "cheapFingerprint",
  }),
  ...declare("full-history", UNION_READ, {
    "scripts/core-boot-causes.mts": "main",
    "scripts/daemon-heap-census.mts": "build",
    "scripts/worker-mcp-exposure-census.mjs": "readLines",
    "src/cli/commands/daemon.ts": "raise",
    "src/cli/commands/fix.ts": "priorFixDispatchHold ledgerLinesNow",
    "src/cli/commands/review.ts": "unclassifiedHoldRecorded",
    "src/lib/adaptive-wip.ts": "readFixRoundUnionRows",
    "src/lib/agent-view.ts": "panelLedgerRows",
    "src/lib/analytics-route.ts": "deriveAnalyticsSnapshotFromLedger scanAnalyticsLedger",
    "src/lib/approval-jobs.ts": "judgeApproval",
    "src/lib/autonomy.ts": "ledgerUnion",
    "src/lib/bakeoff-trigger.ts": "readAuditedBakeoffLedger runDeploymentBakeoff",
    "src/lib/benchmark-cohort.ts": "createReadStream",
    "src/lib/benchmark-run.ts": "receiptOrphanedAssignments reportSilentHostLocks",
    "src/lib/cash-invoice-reconcile.ts": "readCashInvoiceReceipts readCashInvoiceReceiptsAsync newestCostExport newestCostExportAsync " +
      "readNewestInvoiceVerdicts readNewestInvoiceVerdictsAsync",
    "src/lib/cash-trial.ts": "readCashTrialReadiness windowedRows",
    "src/lib/ci-risk-readout.ts": "readCiRiskRows",
    "src/lib/config-gardener.ts": "readRandomisedEvidenceRows",
    "src/lib/cost-anomaly.ts": "readReportedAnomalies",
    "src/lib/coverage-improvement.ts": "fetchMergedCoverageArtifact",
    "src/lib/coverage-nightly-intake.ts": "readCoverageNightlySummary",
    "src/lib/cpu-waste.ts": "forgetOldCounts",
    "src/lib/daemon.ts": "readClosedDependencyRows readRestartHistoryLines recordAlertInboxItems readTrace",
    "src/lib/daily-progress-collector.ts": "readArchive readDailyActivity",
    "src/lib/dep-review.ts": "proposalTaskLedgerRows",
    "src/lib/dispatch-claim.ts": "reclaimSilentDispatchClaim sweepSilentDispatchClaims freshHandBuildHold",
    "src/lib/efficiency-gardener.ts": "readPass",
    "src/lib/escalate.ts": "primaryShadowOperatorChannel ledgerClassTier",
    "src/lib/escalation-catalogue.ts": "escalateOwnerMergeWait createHostHeadroomPage claimStallRows escalateTargetJobStalled",
    "src/lib/escalation-conversation.ts": "createEscalationConversationReader",
    "src/lib/escalation-debounce.ts": "episodeRows",
    "src/lib/evidence-coverage-gardener.ts": "readRows",
    "src/lib/expiring-budget.ts": "readAssignmentHistoryRows",
    "src/lib/field-trials-cross-lab-review.ts": "readCrossLabReviewLines",
    "src/lib/field-trials-flow.ts": "readControlledLedgerRows",
    "src/lib/field-trials-site-aggregates.ts": "draftingCalls",
    "src/lib/fix-learnings-shadow.ts": "fixLearningsInjection",
    "src/lib/fix-lineage-replay.ts": "readFixLineageLedger",
    "src/lib/fix-scope-history.ts": "readFixScopeHistory",
    "src/lib/fix-self-check.ts": "selfCheckBoundMs",
    "src/lib/flake-incident-gardener.ts": "readFlakeIncidentRows",
    "src/lib/fleet-flow-detectors.ts": "recentRows",
    "src/lib/fleet-lane.ts": "noteOnlyQuestion triageFleetLane",
    "src/lib/fleet-liveness.ts": "readLivenessRows createLivenessRowReader",
    "src/lib/flow-gardener.ts": "observeAdmissionFlow readFlowLedger",
    "src/lib/flow-remedy-gardener.ts": "readLadderRecords",
    "src/lib/follow-up-policy.ts": "readFollowUpHistory createFollowUpHistoryReader",
    "src/lib/foreign-pause-detector.ts": "evaluateForeignPauseDetectors",
    "src/lib/gardener-overseer.ts": "readRows readEscalationRows",
    "src/lib/gardener-spend.ts": "captureGardenerSpendSource",
    "src/lib/github-delivery-log.ts": "redeliverFailed",
    "src/lib/goals.ts": "log",
    "src/lib/human-gate.ts": "measureFeedbackAge",
    "src/lib/human-handoff.ts": "readHumanHandoffs",
    "src/lib/idle-capacity-detector.ts": "evaluateIdleCapacityDetectors",
    "src/lib/impossible-canary.ts": "run",
    "src/lib/inbox-bakeoff.ts": "bakeoffHasNoCashReservation",
    "src/lib/inbox-replay.ts": "classificationStates",
    "src/lib/inbox-responder.ts": "createThreadEventSync",
    "src/lib/incidents-view.ts": "legacy",
    "src/lib/isolation.ts": "onSelectionAssignment",
    "src/lib/issue-revalidation-garden.ts": "productionIssueRevalidationPorts",
    "src/lib/judge-calibration.ts": "growPrivateRiskReplayAtMeasurement",
    "src/lib/judge-replay-batch.ts": "recentSettledCorpusGrowth",
    "src/lib/kimi-build-canary.ts": "readKimiBuildCanaryRows",
    "src/lib/knowledge-gardener.ts": "log",
    "src/lib/ledger-day-rows.ts": "createLedgerDayRowsReader",
    "src/lib/ledger-replay.ts": "resolveReplayLedgerLines",
    "src/lib/light-pass-open-pr-list.ts": "log",
    "src/lib/luna-build-canary.ts": "readLunaBuildCanaryRows",
    "src/lib/main-health-rung.ts": "readMainRepairHistory",
    "src/lib/measurement-cadence.ts": "runWipeTestCadenceReport readRangeSync runKnowledgeMeasurement writeSpendPerMergedDays projectLine " +
      "createLatestMeasurementReader latestMeasurementDetail ciLearningHandFixInput",
    "src/lib/memory-waste.ts": "raise",
    "src/lib/model-trial.ts": "recordModelTrialResults",
    "src/lib/now-view.ts": "ledgerRowsOver createNowView",
    "src/lib/onboarding-golive.ts": "shadowRows",
    "src/lib/operator-agent.ts": "readOperatorAgentUnion readOperatorAgentUnionAsync",
    "src/lib/ops-pr-watch.ts": "readOpsPullRequestWatchLines",
    "src/lib/panel-graph.ts": "readRetainedHumanReleases inboxReplyAuditState newestActivityRows",
    "src/lib/papercuts.ts": "readPapercutInventory",
    "src/lib/plan-task-move.ts": "observeStalledMoves",
    "src/lib/expected-symptom.ts": "readSymptomRows",
    "src/lib/pr-open.ts": "previousRefusedOpen",
    "src/lib/pr-owner-ledger.ts": "readClaimKeys",
    "src/lib/pr-state.ts": "readLedger",
    "src/lib/preopen-gate-health.ts": "(module)",
    "src/lib/producer-completeness.ts": "auditRuntimeAdoption",
    "src/lib/product-build.ts": "readTargetExecution",
    "src/lib/product-case.ts": "(module)",
    "src/lib/product-notes.ts": "readRunAnswer",
    "src/lib/product-plan-operation.ts": "planRunState drainedQueuePlanner planAnswerReader",
    "src/lib/progress-watchdog-drain-memo.ts": "readRecentFixRounds",
    "src/lib/queue-judge-gardener.ts": "ledger",
    "src/lib/read-model-consistency.ts": "closeRecoveredEscalation",
    "src/lib/reader-agreement.ts": "readBoardLedgerWindow",
    "src/lib/receipt.ts": "resolveReceiptLedgerLines",
    "src/lib/redesign-gardener.ts": "ledger",
    "src/lib/refusal-clusters.ts": "log",
    "src/lib/replay-harness.ts": "readGoldenReplayLedger",
    "src/lib/report-commands.ts": "ledgerGrepCommand",
    "src/lib/repository-flow.ts": "commitTrailerIndex",
    "src/lib/retro.ts": "readRetroLedgerNdjson readUnreadRuns resolveFollowupEvidence",
    "src/lib/review-reasons-mirror.ts": "mirrorReviewReasons readWholeReviews",
    "src/lib/review-replay-sample.ts": "readReviewReplayLedger",
    "src/lib/review-shadow-pairs.ts": "readShadowPairRows",
    "src/lib/review-triage.ts": "readReviewTriageLines",
    "src/lib/review-trial-pairs.ts": "postedReviewsOfLastDay",
    "src/lib/review.ts": "readPlanLintRetryRows recoverPromisedFollowUpReports proofDurationP90s readReviewClaimHeartbeats",
    "src/lib/reviewer-accuracy-preference.ts": "readReviewerAccuracyRows",
    "src/lib/reviewer-calibration.ts": "readCalibrationRows readCalibrationIdle readCalibrationAttemptRows",
    "src/lib/reviewer-duration-tail.ts": "reviewerTailHistory",
    "src/lib/reviewer-health.ts": "createReadStream",
    "src/lib/reviewer-model-incidents.ts": "calibrationRows",
    "src/lib/risk-judge-exam-run.ts": "examineRiskJudge",
    "src/lib/routing-experiment-result.ts": "recordRoutingExperimentResults",
    "src/lib/routing-experiments.ts": "routingAbCommand",
    "src/lib/routing-policy-estimate.ts": "recordRoutingPolicyEstimates",
    "src/lib/rule-efficacy.ts": "ledgerUnion",
    "src/lib/run-child.ts": "settleRunChildBacklog",
    "src/lib/script-waste.ts": "buildRows",
    "src/lib/selector-shadow-gardener.ts": "readSelectorShadowObservations",
    "src/lib/serve-policy-convergence.ts": "serveImageSwapFirstSeenMsFromLedger",
    "src/lib/shared-run-failure.ts": "escalateSharedRunFailure",
    "src/lib/skill-eval-command.ts": "log",
    "src/lib/skill-workshop.ts": "closeSkillDraft withdrawLegacyOutcomeOnlyDrafts readLockedSkillDraftLedger",
    "src/lib/source-size-followup.ts": "consumeSourceSizeFollowup",
    "src/lib/sre-lane.ts": "readInterventionRoutingHistory readPullRequestDispositions routeOperatorInterventions",
    "src/lib/status.ts": "readMergeCreditedTaskIds load readLedgerUnionBounded",
    "src/lib/stranded-task-detector.ts": "evaluateStrandedTaskDetectors",
    "src/lib/stuck-state-gardener.ts": "readStuckStateRows",
    "src/lib/sweep.ts": "readConflictGardenLedger conflictGardenEscalatedAtHead readStickyReviewerHistory " +
      "productPlanReviewRuns selection redispatchSecurityProducerOnce readFixRoundArchiveRows " +
      "readOpenEscalationHistory contradictoryPrior expeditePastWipHistoryReader terminalKeysInArchives",
    "src/lib/test-gardener.ts": "readTestGardenFlakeRows",
    "src/lib/triage-lane-outcomes.ts": "fold",
    "src/lib/verdict-calibration.ts": "ledgerUnion",
    "src/lib/wipe-test.ts": "readWipeTestPairRowsAsync",
    "src/lib/workstreams-view.ts": "loadLegacy",
    "src/run-task.ts": "prOwnerRecoverCommonPorts followupLedgerUnionNdjson reservationReapJournal " +
      "readRetroTriggerLedger triageClaimSweepForPass wipeTestSandboxFetchDurations " +
      "projectDispatchLedgerRow grepAnchorTrue rowsWithArchivedVerifyHumanVerdicts " +
      "rowsWithArchivedVerifyHumanVerdictsAsync skillEffectivenessCommand skillLifecycleCommand run " +
      "readClaimFlow claimAllowedByFlow releaseLedgerLines",
  }),
  ...declare("full-history", READ_PORT, {
    "scripts/private-routing-daily-review.mjs": "dailyRoutingReview",
    "src/lib/backlog-gardener.ts": "readBacklogLedgerRecords backlogGardenSpec",
    "src/lib/ci-friction-gardener.ts": "readCiFrictionLedgerRecords",
    "src/lib/config-gardener.ts": "readConfigGardenLedgerRows buildConfigInventory",
    "src/lib/field-trials-model-trials.ts": "readModelTrialRows",
    "src/lib/knowledge-gardener.ts": "readMeasuredLearningOutcomes",
    "src/lib/ledger-evidence.ts": "stageLedgerEvidence",
    "src/lib/measurement-cadence.ts": "ledgerUnion runMeasurementCadenceReport",
    "src/lib/procedures-command.ts": "stateDir",
    "src/lib/read-only-inspection.ts": "readOnlyInspectionCommand",
    "src/lib/reader-agreement.ts": "independentFigures",
    "src/lib/run-child-mode.ts": "readRunChildModeUnion",
    "src/lib/scout-gardener.ts": "scoutGardenSpec",
    "src/lib/skill-workshop.ts": "recheckSkillRetirement",
    "src/run-task.ts": "authorityCommand creditedProofVisibility runDigestCadence log productionMechanicalPort",
  }),
  ...declare("full-history", OWN_LISTING, {
    "scripts/daemon-heap-census.mts": "writeSyntheticCorpus",
    "scripts/mount-headroom-sweep.mjs": "scanLedgerCorpus",
    "scripts/private-routing-daily-review.mjs": "readSource",
    "src/lib/analytics-route.ts": "checkpointSource",
    "src/lib/benchmark-cohort.ts": "manifest benchmarkCohortInputs",
    "src/lib/digest.ts": "readDigestWindow",
    "src/lib/dispatch-claim.ts": "claimLedgerFiles readRunLedger",
    "src/lib/quiet-worker-watchdog.ts": "readRangeSync",
    "src/lib/read-model-consistency.ts": "compareSnapshot",
    "src/lib/reviewer-health.ts": "readReviewerHealthRows",
    "src/lib/skill-workshop.ts": "readdirSync readFileSync",
    "src/lib/sweep.ts": "createPriorReviewArchiveReader terminalArchiveSignature readRangeSync",
    "src/run-task.ts": "ledgerCorpusFiles projectRetroReadCost",
  }),
  ...declare("full-history", LISTING_AND_READ, {
    "src/lib/after-check.ts": "readStepHours",
    "src/lib/benchmark-aa.ts": "readAaLedgerEvidence",
    "src/lib/benchmark-paid-pilot.ts": "readPaidPilotEvidence",
    "src/lib/field-trials-flow.ts": "newSeen",
    "src/lib/garden-registry.ts": "readShadowCiFrictionLedger",
    "src/lib/product-plan-operation.ts": "readProductPlanLedgerEvidence",
    "src/lib/sweep.ts": "createEscalationTriageHistoryReader",
    "src/lib/task-case-file.ts": "readTaskCaseLedgers",
  }),
];

/** The upload rung refuses to move any archive while this is not zero. */
export const LEDGER_COLD_FULL_HISTORY_COUNT = LEDGER_COLD_READER_REGISTRY.filter((row) => row.cold === "full-history").length;

/** The reader's own module: its calls are the implementation, not consumers. */
const UNION_MODULE = "src/lib/ledger-union.ts";
const ENTRY_POINT =
  /\b(?:openLedgerUnion|auditLedgerUnion|readLedgerUnionRawLines\w*|readLedgerUnionRecords\w*|resolveLedgerUnion\w*|createIncrementalLedgerUnion|ledgerRowsFor\w*|ledgerRotationEntries)\b/;
/** Import, re-export and `await import` bindings name a reader without reading. */
const BINDINGS =
  /^[ \t]*(?:(?:import|export)\s+(?:type\s+)?(?:\w+\s*,\s*)?(?:\*\s+as\s+\w+|\{[^}]*\}|\w+)\s*from\b|(?:const|let)\s*\{[^}]*\}\s*=\s*await\s+import\b)[^\n]*/gm;
/** A binding that renames a reader is kept: its later calls carry a name the census cannot see. */
const RENAMED = new RegExp(`${ENTRY_POINT.source}(?:\\s+as\\b|\\s*:)`);
/** Text that only mentions a reader: strings, regex literals, comments and `typeof` types. A template with `${` is kept. */
const MENTIONS =
  /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|\$(?!\{)|[^`\\$])*`|(?<=(?:^|[=(,:!&|?{;[]|\breturn)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/|(?<=^|\s)\/\/.*|\/\*.*?(?:\*\/|$)|\btypeof\s+\w+/g;

export interface LedgerColdReaderSite {
  file: string;
  site: string;
  /** 1-based, for a failure message. */
  line: number;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.[cm]?[jt]s$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) ? [path] : [];
  });
}

/** Every line under `root`'s `src/` and `scripts/` that reads through an entry point. */
export function findLedgerColdReaderSites(root: string): LedgerColdReaderSite[] {
  const sites: LedgerColdReaderSite[] = [];
  for (const path of ["src", "scripts"].flatMap((dir) => sourceFiles(join(root, dir))).sort()) {
    const file = relative(root, path).split(sep).join("/");
    if (file === UNION_MODULE) continue;
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n");
    const code = text.replace(BINDINGS, (statement) => (RENAMED.test(statement) ? statement : statement.replace(/[^\n]/g, ""))).split("\n");
    code.forEach((line, index) => {
      if (/^\s*(?:\*|\/\/)/.test(line) || !ENTRY_POINT.test(line.replace(MENTIONS, " "))) return;
      sites.push({ file, site: enclosingSiteName(lines, index), line: index + 1 });
    });
  }
  return sites;
}

/** Every way `registry` and the tree under `root` disagree; empty when they agree. */
export function ledgerColdReaderFindings(root: string, registry: readonly LedgerColdReaderRow[] = LEDGER_COLD_READER_REGISTRY): string[] {
  const key = (at: { file: string; site: string }): string => `${at.file} ${at.site || "(module)"}`;
  const sites = findLedgerColdReaderSites(root);
  const found = new Set(sites.map(key));
  const declared = new Set<string>();
  const findings: string[] = [];
  for (const row of registry) {
    if (declared.has(key(row))) findings.push(`duplicate row: ${key(row)}`);
    declared.add(key(row));
    if (!found.has(key(row))) findings.push(`stale row: ${key(row)} reads no ledger archive`);
    if (row.reason.trim() === "") findings.push(`blank reason: ${key(row)}`);
    if (!LEDGER_COLD_VALUES.includes(row.cold)) findings.push(`unknown cold value: ${key(row)} says "${row.cold}"`);
  }
  for (const at of sites) {
    if (!declared.has(key(at))) findings.push(`undeclared reader: ${key(at)} (line ${at.line})`);
  }
  return findings;
}

export function assertLedgerColdReaderCensusClean(root: string, registry?: readonly LedgerColdReaderRow[]): void {
  const findings = ledgerColdReaderFindings(root, registry);
  if (findings.length === 0) return;
  throw new Error(`ledger cold-reader census (declare each in ${LEDGER_COLD_READERS_FILE}):\n${findings.join("\n")}`);
}
