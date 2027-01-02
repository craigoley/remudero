// @census-reads: src/ test/every-live-ledger-decision-step-survives-rotation.test.ts — every ledger step read under src, the retained steps, itself.
import assert from "node:assert/strict";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { DECISION_RELEVANT_LEDGER_STEPS, appendLedger, rotateLedger, type LedgerLine } from "#src/lib/ledger.js";
import { REFUSAL_AMENDMENT_STEP, commentOnlyStaleProofCandidates } from "#src/lib/refusal-amendment.js";
import { readLedgerLines } from "#src/lib/status.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runWorkerStallDetectorRung } from "#test/helpers/run-task-test.js";
import * as sweepModule from "#test/helpers/sweep-test.js";
import type { OpenPrView, SweepDeps } from "#test/helpers/sweep-test.js";

// W1-T8621. A rotation archives every row whose step DECISION_RELEVANT_LEDGER_STEPS does not hold. A reader that opens
// the archives still finds it; one that reads only the live file forgets it, minutes later, and acts again. The census in
// test/ledger-rotation.test.ts sees a step only where it is written as a quoted literal. This one resolves the constants
// too, over every file under src, and each read it finds is retained or carries a classed reason below.

/** Why an unretained step may be read. `display`: nothing acts on it. `union`: the reader's rows come from the archives as
 *  well, checked against `through`. `no_writer`: nothing writes the step to the ledger. `transient`: only rows newer than
 *  any rotation, or rows the reader holds itself, decide anything. */
type ExemptClass = "display" | "union" | "no_writer" | "transient";
interface Exemption {
  /** `<file under src>:<enclosing top-level declaration>` */
  readonly reader: string;
  readonly class: ExemptClass;
  readonly steps: readonly string[];
  readonly reason: string;
  /** `union` only: the `<file>:<function>` that opens the archives, when the reader's own file does not. */
  readonly through?: string;
}

interface StepRead { readonly reader: string; readonly step: string; readonly via: string }
interface Census { readonly files: ReadonlyMap<string, string>; readonly reads: readonly StepRead[]; readonly unresolved: readonly string[] }

const CONST_NAME = "[A-Z][A-Z0-9_]{2,}";
const READ = new RegExp(String.raw`(?<![\w$.])([\w$)\]!?.]*?)\bstep\s*(?:===|!==)\s*(?:"([^"]+)"|'([^']+)'|(?:[A-Za-z_$][\w$]*\.)?(${CONST_NAME})\b(?!\s*[.([]))`, "g");
const SWITCH = /switch\s*\(\s*[\w$.?!]*\bstep\s*\)\s*\{/g;
const CASE = new RegExp(String.raw`case\s+(?:"([^"]+)"|(${CONST_NAME}))\s*:`, "g");
const CONSTANT = new RegExp(String.raw`^\s*(?:export\s+)?const\s+(${CONST_NAME})\s*(?::\s*string\s*)?=\s*(?:"([^"\n]+)"|` +
  "`([^`\\n]+)`" + String.raw`|(${CONST_NAME}))\s*(?:as\s+const\s*)?;`, "gm");
const DECLARATION = /^(?:export\s+)?(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm;
/** A call of a reader that opens the archives, or that reader handed on as a value; never its declaration, type or import. */
const ARCHIVE_READER = /(?<!function\s)(?<!function\*\s)(?<!typeof\s)\b(?:\w*LedgerUnion\w*|ledgerRowsFor(?:Sync)?|createFixRoundUnionReader|createEscalationTriageHistoryReader|ledgerRotationEntries)(?=\s*[(),;])/;
const opensArchives = (src: string) => ARCHIVE_READER.test(src.replace(/^import [\s\S]*?;$/gm, ""));

function sources(root: string): Map<string, string> {
  return new Map(globSync("src/**/*.ts", { cwd: root }).map((rel) => rel.replaceAll("\\", "/")).sort()
    .map((rel) => [rel.slice("src/".length), readFileSync(join(root, rel), "utf8")]));
}

/** Every step string a constant of this name holds: the reading file's own, else each one of that name in src. */
function constantResolver(files: ReadonlyMap<string, string>): (file: string, name: string) => string[] {
  const table = new Map<string, Map<string, { text?: string; template?: string; alias?: string }>>();
  for (const [file, src] of files) {
    for (const m of src.matchAll(CONSTANT)) {
      const of = table.get(m[1]!) ?? new Map();
      table.set(m[1]!, of.set(file, { text: m[2], template: m[3], alias: m[4] }));
    }
  }
  const resolve = (file: string, name: string, depth = 0): string[] => {
    const named = table.get(name);
    if (named === undefined || depth > 4) return [];
    const at = named.has(file) ? [[file, named.get(file)!] as const] : [...named];
    return [...new Set(at.flatMap(([home, value]) => {
      if (value.text !== undefined) return [value.text];
      if (value.alias !== undefined) return resolve(home, value.alias, depth + 1);
      let texts = [value.template!];
      for (const part of new Set([...value.template!.matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]!))) {
        texts = resolve(home, part, depth + 1).flatMap((v) => texts.map((text) => text.replaceAll(`\${${part}}`, v)));
      }
      return texts;
    }))];
  };
  return resolve;
}

function declarationsOf(src: string): Array<{ name: string; from: number }> {
  return [...src.matchAll(DECLARATION)].map((m) => ({ name: m[1]!, from: m.index }));
}

/** A callback with the ledger logger's own signature, `(step, extra) => …`. The step it tests is the row being written now. */
const LOG_CALLBACK = /\(\s*step\s*(?::\s*string\s*)?,\s*_?(?:extra|fields|detail|details|data)\b[^()]*\)\s*(?::\s*void\s*)?=>/g;

/** The body of each {@link LOG_CALLBACK} of a source, so a test of its bare `step` is no read of the ledger. */
function logCallbackBodies(src: string): Array<{ from: number; to: number }> {
  const code = src.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (text) => " ".repeat(text.length));
  return [...code.matchAll(LOG_CALLBACK)].map((m) => {
    const from = m.index + m[0].length;
    let to = from;
    for (let depth = 0; to < code.length; to += 1) {
      const c = code[to]!;
      if ("([{".includes(c)) depth += 1;
      else if (")]}".includes(c)) depth -= 1;
      if (depth < 0 || (depth === 0 && (c === "}" || c === "," || c === ";"))) break;
    }
    return { from, to };
  });
}

function stepReadCensus(files: ReadonlyMap<string, string>): Census {
  const resolve = constantResolver(files);
  const reads: StepRead[] = [];
  const unresolved = new Set<string>();
  for (const [file, src] of files) {
    const declared = declarationsOf(src);
    const inHand = logCallbackBodies(src);
    const readerAt = (at: number) => `${file}:${declared.findLast((d) => d.from <= at)?.name ?? "module"}`;
    const add = (at: number, literal: string | undefined, name: string | undefined) => {
      const line = src.slice(src.lastIndexOf("\n", at) + 1, at);
      if (/^\s*(?:\*|\/\*|\/\/)/.test(line)) return; // prose
      const steps = literal !== undefined ? [literal] : resolve(file, name!);
      if (steps.length === 0) unresolved.add(`${file}:${name}`);
      for (const step of steps) reads.push({ reader: readerAt(at), step, via: name ?? "literal" });
    };
    for (const m of src.matchAll(READ)) {
      if (/typeof\s+$/.test(src.slice(Math.max(0, m.index - 12), m.index))) continue; // a shape guard names a type
      const literal = m[2] ?? m[3];
      if (m[1] === "" && inHand.some((body) => body.from <= m.index && m.index < body.to)) continue;
      if (literal !== undefined && m[1]!.endsWith(".")) continue; // `.step === "literal"`: test/ledger-rotation.test.ts owns it
      add(m.index, literal, m[4]);
    }
    for (const open of src.matchAll(SWITCH)) {
      let end = open.index + open[0].length;
      for (let depth = 1; depth > 0 && end < src.length; end += 1) depth += src[end] === "{" ? 1 : src[end] === "}" ? -1 : 0;
      for (const m of src.slice(open.index, end).matchAll(CASE)) add(open.index, m[1], m[2]);
    }
  }
  return { files, reads, unresolved: [...unresolved].sort() };
}

function bodyOf(files: ReadonlyMap<string, string>, place: string): string | undefined {
  const cut = place.lastIndexOf(":");
  const src = files.get(place.slice(0, cut));
  if (src === undefined) return undefined;
  const declared = declarationsOf(src);
  const at = declared.findIndex((d) => d.name === place.slice(cut + 1));
  return at < 0 ? undefined : src.slice(declared[at]!.from, declared[at + 1]?.from);
}

/** What the census refuses: a read that is neither retained nor exempt, and an exemption that is not (or is no longer) true. */
function censusFaults(census: Census, retained: ReadonlySet<string>, exemptions: readonly Exemption[]): string[] {
  const faults = new Set<string>();
  const exempt = new Set(exemptions.flatMap((e) => e.steps.map((step) => `${e.reader} ${step}`)));
  const unretained = new Set<string>();
  for (const read of census.reads) {
    if (retained.has(read.step)) continue;
    unretained.add(`${read.reader} ${read.step}`);
    if (!exempt.has(`${read.reader} ${read.step}`)) {
      faults.add(`${read.reader} reads ${read.step} through ${read.via}, and rotation does not retain it`);
    }
  }
  for (const entry of exemptions) {
    for (const step of entry.steps) {
      if (!unretained.has(`${entry.reader} ${step}`)) faults.add(`${entry.reader} no longer reads ${step} unretained: remove the entry`);
    }
    if (entry.class !== "union") continue;
    const opener = entry.through === undefined
      ? census.files.get(entry.reader.slice(0, entry.reader.lastIndexOf(":"))) : bodyOf(census.files, entry.through);
    if (opener === undefined || !opensArchives(opener)) {
      faults.add(`${entry.reader} is classed union, and ${entry.through ?? "its file"} opens no archive`);
    }
  }
  return [...faults].sort();
}

const IN_HAND = "the row or event being logged now, seen in memory; nothing reads it back";
const NOT_A_STEP = "a phase name in memory, not a ledger step";
const ARCHIVED = "its rows are read from the archives as well as the live file";
const EXEMPTIONS: readonly Exemption[] = [
  { reader: "cli/commands/daemon.ts:daemonCommand", class: "union", steps: ["dispatch.ops_catalog_refreshed"], reason: ARCHIVED },
  { reader: "cli/commands/daemon.ts:recentOpsFullRefreshes", class: "union", steps: ["dispatch.ops_catalog_refreshed"], reason: ARCHIVED },
  { reader: "cli/commands/fix.ts:priorFixDispatchHold", class: "union", steps: ["fix.spawn_activity_after_abandon", "fix.spawn_reclaimed"], reason: ARCHIVED },
  { reader: "cli/commands/sweep.ts:buildSweepHook", class: "no_writer", steps: ["sweep.fix.context_unbound"], reason: IN_HAND },
  { reader: "lib/actions-view.ts:createActionsView", class: "display", steps: ["external_effect.reconciled"], reason: "shadow comparison of the actions view" },
  { reader: "lib/adaptive-wip.ts:fixRoundReaderFor", class: "union", steps: ["sweep.fix.claim_yielded", "worker.assignment"], reason: ARCHIVED },
  { reader: "lib/analytics-route.ts:captureCheckpointLine", class: "union", steps: ["worker.assignment"], reason: ARCHIVED },
  { reader: "lib/analytics-timeseries.ts:createHistoricalSeriesAccumulator", class: "union", steps: ["worker.assignment"], through: "lib/adaptive-wip.ts:readFixRoundUnionRows", reason: ARCHIVED },
  { reader: "lib/auto-triage.ts:failedFireBackoff", class: "union", steps: ["auto_triage.refusal_repeated"], through: "run-task.ts:autoTriageRefusalHistory", reason: ARCHIVED },
  { reader: "lib/backlog-gardener.ts:backlogEvidence", class: "union", steps: ["dispatch.value.calibrated"], reason: ARCHIVED },
  { reader: "lib/bakeoff-trigger.ts:legacyCadenceReplayEvidence", class: "union", steps: ["judge_replay.answered", "judge_replay.finished", "knowledge.measured"], reason: ARCHIVED },
  { reader: "lib/benchmark-run.ts:reportSilentHostLocks", class: "union", steps: ["daemon.inflight_host_lock_silent"], reason: ARCHIVED },
  { reader: "lib/cash-invoice-reconcile.ts:exportCandidate", class: "union", steps: ["cash.invoice.reconcile_failed"], reason: ARCHIVED },
  { reader: "lib/commit-message.ts:readCommitMessages", class: "no_writer", steps: ["emitter-checks"], reason: NOT_A_STEP },
  { reader: "lib/config-gardener.ts:randomisedRecommendationSource", class: "union", steps: ["config.randomised_finding"], reason: ARCHIVED },
  { reader: "lib/conflict-gardener-governor.ts:conflictGardenGovernorVerdict", class: "union", steps: ["conflict_garden.act", "conflict_garden.verified"], through: "lib/sweep.ts:readConflictGardenLedger", reason: ARCHIVED },
  { reader: "lib/conflict-gardener.ts:runConflictGarden", class: "union", steps: ["conflict_garden.act", "conflict_garden.escalated", "conflict_garden.judged", "conflict_garden.verified"], through: "lib/sweep.ts:readConflictGardenLedger", reason: ARCHIVED },
  { reader: "lib/cost-anomaly.ts:alreadyLedgeredRunningLongRunIds", class: "union", steps: ["run.running_long"], reason: ARCHIVED },
  { reader: "lib/cpu-waste.ts:foldCpuDays", class: "union", steps: ["daemon.container_cpu", "field-trials.refresh", "garden.pass", "run_child.main_thread_cpu", "run_child.spawned", "serve.cpu_budget"], reason: ARCHIVED },
  { reader: "lib/daemon-health.ts:deriveLastPoll", class: "display", steps: ["daemon.idle_starved.pulse"], reason: "newest daemon row's age and cadence for health, panel, now view and rmd doctor; no act follows" },
  { reader: "lib/daemon-memory-census.ts:compareDaemonMemoryGenerations", class: "union", steps: ["daemon.memory"], through: "lib/memory-waste.ts:ledgerRows", reason: ARCHIVED },
  { reader: "lib/daemon.ts:alertInboxRetirementHistory", class: "union", steps: ["ops.alert_inbox_retired"], reason: ARCHIVED },
  { reader: "lib/daemon.ts:isOpsPullRequestWatchRow", class: "union", steps: ["ops_pr.red_stalled", "ops_pr.watch_unreadable"], reason: ARCHIVED },
  { reader: "lib/daemon.ts:previousDispatchWasExpedited", class: "union", steps: ["dispatch.expedited"], reason: ARCHIVED },
  { reader: "lib/daemon.ts:recordAlertInboxItems", class: "union", steps: ["ops.alert_inbox_retired"], reason: ARCHIVED },
  { reader: "lib/daemon.ts:runDaemon", class: "union", steps: ["run_child.abort", "run_child.spawned"], reason: ARCHIVED },
  { reader: "lib/daemon.ts:settledSweepDurations", class: "union", steps: ["daemon.sweep.settled"], reason: ARCHIVED },
  { reader: "lib/delegation-profile.ts:foldDelegationProfiles", class: "union", steps: ["panel.operator_agent_delegation_decision", "panel.operator_agent_delegation_profile"], through: "lib/operator-agent.ts:readOperatorAgentUnion", reason: ARCHIVED },
  { reader: "lib/descendant-memory-bound.ts:descendantBoundPorts", class: "no_writer", steps: ["worker.descendant_memory_killed"], reason: IN_HAND },
  { reader: "lib/digest.ts:safetyStopLine", class: "display", steps: ["risk_stop.rebuilt"], reason: "one line of digest text; the cadence digest reads live only, so a rotated rebuild goes unmentioned there" },
  { reader: "lib/digest.ts:weeklyTokenWasteLines", class: "display", steps: ["review.verdict_settled"], reason: "weekly digest measurement only, and read through the archives" },
  { reader: "lib/dispatch-frontier-summary.ts:indexFrontierSummaryDays", class: "display", steps: ["dispatch.frontier_summary"], reason: "a restart only writes the day's row again; nothing pages or dispatches on it" },
  { reader: "lib/dispatch-starvation.ts:indexStarvationLedger", class: "display", steps: ["dispatch.starved"], reason: "a restart only writes the day's row again; nothing pages or dispatches on it" },
  { reader: "lib/draft-account.ts:observeDraftAccount", class: "no_writer", steps: ["inbox.draft_autofixed", "inbox.draft_escalated", "inbox.draft_relint"], reason: IN_HAND },
  { reader: "lib/efficiency-gardener.ts:directReading", class: "union", steps: ["daemon.loop_stall_profile", "garden.lifecycle"], reason: ARCHIVED },
  { reader: "lib/escalation-catalogue.ts:classifyEndedDaemonProcesses", class: "transient", steps: ["cli.uncaught_exception", "daemon.idle_starved.enter"], reason: "needed once, at the boot after a crash, which then records the cause in daemon.crash.abnormal_exit" },
  { reader: "lib/escalation-catalogue.ts:createHostHeadroomPage", class: "union", steps: ["dispatch.host_headroom.cleared", "dispatch.host_headroom.escalated", "dispatch.host_headroom.recovered"], reason: ARCHIVED },
  { reader: "lib/escalation-catalogue.ts:escalateClaimStallCleared", class: "union", steps: ["dispatch.claim_stall.cleared"], reason: ARCHIVED },
  { reader: "lib/escalation-catalogue.ts:escalateNoTaskStarted", class: "union", steps: ["dispatch.no_start.escalated"], reason: ARCHIVED },
  { reader: "lib/escalation-catalogue.ts:escalateReplayStranded", class: "transient", steps: ["inbox.replay_escalated"], reason: "the replay store on disk is checked and written first, so a lost row cannot page twice" },
  { reader: "lib/escalation-catalogue.ts:escalateTargetJobStalled", class: "union", steps: ["target_job.stall_escalated"], reason: ARCHIVED },
  { reader: "lib/escalation-catalogue.ts:openNoStartPages", class: "union", steps: ["dispatch.no_start.cleared", "dispatch.no_start.escalated"], reason: ARCHIVED },
  { reader: "lib/escalation-catalogue.ts:openSreLaneUnresolvedIssue", class: "union", steps: ["sre_lane.unresolved_cleared"], reason: ARCHIVED },
  { reader: "lib/escalation-catalogue.ts:sweepStageStreakState", class: "union", steps: ["sweep.stage.failed", "sweep.stage.recovered", "sweep.stage_failing.cleared", "sweep.stage_failing.escalated"], reason: ARCHIVED },
  { reader: "lib/escalation-debounce.ts:mainHealthEpisodes", class: "union", steps: ["escalation.confirmation_pending"], reason: ARCHIVED },
  { reader: "lib/experiment-promotion.ts:fixPromptLessonObservations", class: "union", steps: ["fix.prompt_lesson_assignment"], through: "lib/flow-remedy-gardener.ts:readLadderRecords", reason: ARCHIVED },
  { reader: "lib/expiring-budget.ts:createAssignmentHistoryReader", class: "transient", steps: ["worker.assignment"], reason: "each sweep pass folds new starts into the flow history on disk" },
  { reader: "lib/field-trials-controlled-release.ts:deriveRegisteredEpoch", class: "union", steps: ["worker.assignment"], through: "lib/adaptive-wip.ts:readFixRoundUnionRows", reason: ARCHIVED },
  { reader: "lib/field-trials-controlled-release.ts:deriveRegisteredEpoch", class: "union", steps: ["codex_experiment.assignment", "codex_experiment.receipt", "worker.attempt"], through: "lib/field-trials-flow.ts:readControlledLedgerRows", reason: ARCHIVED },
  { reader: "lib/field-trials-cross-lab-review.ts:deriveCrossLabReviewInput", class: "display", steps: ["review.cross_lab_reviewer"], reason: "published measurement only" },
  { reader: "lib/field-trials-flow.ts:buildFieldTrialsFlowSnapshot", class: "display", steps: ["gate.fire_rates"], reason: "published measurement only" },
  { reader: "lib/field-trials-flow.ts:flowRelevant", class: "display", steps: ["gate.fire_rates"], reason: "published measurement only" },
  { reader: "lib/field-trials-flow.ts:projectFlowRow", class: "display", steps: ["gate.fire_rates"], reason: "published measurement only" },
  { reader: "lib/field-trials-judges.ts:projectJudgeTrialRow", class: "display", steps: ["judge_shadow.refused"], reason: "published measurement only" },
  { reader: "lib/field-trials-judges.ts:projectJudgeTrialRow", class: "union", steps: ["judge_replay.answered", "judge_replay.finished"], through: "lib/bakeoff-trigger.ts:readAuditedBakeoffLedger", reason: ARCHIVED },
  { reader: "lib/field-trials-model-trials.ts:deriveModelTrialsInput", class: "union", steps: ["model_trial.result"], reason: ARCHIVED },
  { reader: "lib/flake-incident-gardener.ts:flakeIncidentRecordEvidence", class: "union", steps: ["test.flake_retry"], reason: ARCHIVED },
  { reader: "lib/fleet-control.ts:sharedPauseReadCache", class: "no_writer", steps: ["wait"], reason: NOT_A_STEP },
  { reader: "lib/fleet-liveness.ts:withoutFutureStamped", class: "union", steps: ["ledger.future_stamp"], reason: ARCHIVED },
  { reader: "lib/flight-signals.ts:summarizeFlightSignalTrips", class: "display", steps: ["worker.flight_signal.tripped"], reason: "measurement-only count with no production caller" },
  { reader: "lib/flow-gardener.ts:runFlowGardener", class: "union", steps: ["flow.would_file"], reason: ARCHIVED },
  { reader: "lib/flow-remedy-gardener.ts:admissionEffect", class: "union", steps: ["admission_flow.shadow"], reason: ARCHIVED },
  { reader: "lib/flow-remedy-gardener.ts:handedOffChecks", class: "union", steps: ["ci_learning.ladder_handoff"], reason: ARCHIVED },
  { reader: "lib/flow-snapshot.ts:startedRound", class: "transient", steps: ["worker.assignment"], reason: "each sweep pass folds new starts into the flow history on disk" },
  { reader: "lib/garden-registry.ts:conflictGardenPass", class: "no_writer", steps: ["conflict_garden.report"], reason: IN_HAND },
  { reader: "lib/gardener-overseer.ts:classifyGardenerStep", class: "union", steps: ["evidence_coverage.pass", "flow.report", "host_resource.failed", "machine_judge.failed", "retro.error", "retro.marker.advanced", "retro.no_op", "retro.preflight_failed", "retro_aborted_integrity", "selector-shadow.report"], reason: ARCHIVED },
  { reader: "lib/github-delivery-log.ts:absorb", class: "union", steps: ["github.delivery.redelivered"], reason: ARCHIVED },
  { reader: "lib/github-delivery-log.ts:loggedDeliveries", class: "display", steps: ["github.delivery"], reason: "turns one row into its deliveries for a log answer, which reads the archives; no act follows" },
  { reader: "lib/github-transport.ts:withGhCadenceLock", class: "no_writer", steps: ["give-up", "locked", "wait"], reason: NOT_A_STEP },
  { reader: "lib/github-transport.ts:withGhCadenceLockAsync", class: "no_writer", steps: ["give-up", "locked", "wait"], reason: NOT_A_STEP },
  { reader: "lib/idle-lane-accounting.ts:idleLaneCauseForStep", class: "no_writer", steps: ["daemon.admission_stood_down", "daemon.boot_gate.deferred", "daemon.cost_governor", "daemon.headroom.degraded", "daemon.queue_governor", "dispatch.lane_parked", "dispatch.new_build_held", "dispatch.value.refused", "dispatch.wip_deferred"], reason: IN_HAND },
  { reader: "lib/idle-lane-accounting.ts:idleLaneCauseForStep", class: "transient", steps: ["daemon.pause", "dispatch.lane_refill_held"], reason: "the 10-minute confirmation window needs a recent hold row anyway, so older rows cannot change the verdict" },
  { reader: "lib/idle-lane-accounting.ts:selectionHoldForStep", class: "transient", steps: ["dispatch.lane_refill_held"], reason: "the 10-minute confirmation window needs a recent hold row anyway, so older rows cannot change the verdict" },
  { reader: "lib/inbox-bakeoff.ts:errorClassOf", class: "no_writer", steps: ["inbox.draft_truncated"], reason: IN_HAND },
  { reader: "lib/inbox-bakeoff.ts:scoreCandidate", class: "no_writer", steps: ["inbox.draft_error", "inbox.draft_synthesized", "inbox.draft_truncated"], reason: IN_HAND },
  { reader: "lib/inbox.ts:threadEventsForRow", class: "union", steps: ["approve.shards_written", "inbox.gardener_outcome", "inbox.gardener_restored", "inbox.gardener_retired", "ratify.approval_retry_scheduled", "ratify.approval_returned"], reason: ARCHIVED },
  { reader: "lib/incident-invariants.ts:RULES", class: "display", steps: ["serve.memory_relieved"], reason: "only a relief count in the headroom finding's message" },
  { reader: "lib/incident-invariants.ts:RULES", class: "transient", steps: ["daemon.pause", "dispatch.lane_refill_held", "dispatch.settled_set", "ledger.rotation_over_limit", "pr.merged", "runtime.loop_lag", "serve.cpu_budget", "serve.memory", "sweep.light_pass.walk_left_behind"], reason: "the monitor holds its own window in memory, and its tail keeps that window across a rotation" },
  { reader: "lib/incident-invariants.ts:headroomReadings", class: "transient", steps: ["serve.memory"], reason: "the monitor holds its own window in memory, and its tail keeps that window across a rotation" },
  { reader: "lib/incident-invariants.ts:loopStallLedgerLine", class: "display", steps: ["runtime.loop_stall_profile"], reason: "only names stack frames in the loop-lag finding's message; never changes whether the rule fires" },
  { reader: "lib/incident-invariants.ts:stallTopFrames", class: "display", steps: ["runtime.loop_stall_profile"], reason: "only names stack frames in the loop-lag finding's message; never changes whether the rule fires" },
  { reader: "lib/incident-invariants.ts:threadProfileText", class: "display", steps: ["serve.thread_profile"], reason: "only text in the CPU-budget finding's message" },
  { reader: "lib/incident-templates.ts:summarizeIncidentRefusalRows", class: "display", steps: ["incident.refused", "incident.refused_sampled", "sre_lane.template_refusals_unread", "sre_lane.template_refused"], reason: "counts copied into another row as context" },
  { reader: "lib/inflight-lock.ts:hostLockSilence", class: "union", steps: ["daemon.inflight_host_lock_silent"], through: "lib/benchmark-run.ts:reportSilentHostLocks", reason: ARCHIVED },
  { reader: "lib/instance-gateway.ts:instancePlanReader", class: "no_writer", steps: ["serve.instance_unavailable"], reason: IN_HAND },
  { reader: "lib/intent-plan.ts:foldIntentPlans", class: "union", steps: ["panel.operator_agent_intent_plan", "panel.operator_agent_intent_plan_event"], through: "lib/operator-agent.ts:readOperatorAgentUnion", reason: ARCHIVED },
  { reader: "lib/issue-revalidation-garden.ts:priorVerdictsFromRows", class: "union", steps: ["issue_revalidation.verdict"], reason: ARCHIVED },
  { reader: "lib/judge-calibration.ts:foldJudgeVerdictRow", class: "union", steps: ["verdict_calibration.outcome"], reason: ARCHIVED },
  { reader: "lib/judge-calibration.ts:growPrivateRiskReplayAtMeasurement", class: "union", steps: ["verdict_calibration.outcome"], reason: ARCHIVED },
  { reader: "lib/judge-calibration.ts:isTypedAnswerStep", class: "display", steps: ["decision.answered"], reason: "scores and measurements only" },
  { reader: "lib/judge-calibration.ts:isTypedAnswerStep", class: "union", steps: ["judge_replay.answered", "shadow_judge.paired"], reason: ARCHIVED },
  { reader: "lib/judge-calibration.ts:judgeCalibrationRow", class: "union", steps: ["verdict_calibration.outcome"], reason: ARCHIVED },
  { reader: "lib/judge-calibration.ts:judgePrimaryAnswerOf", class: "display", steps: ["judge_primary.answered"], reason: "published field-trial figures only, read through the archives" },
  { reader: "lib/judge-calibration.ts:judgeShadowTypedAnswer", class: "display", steps: ["judge_shadow.refused"], reason: "analytics and field-trial figures only, both read through the archives" },
  { reader: "lib/judge-shadow.ts:askPrimaryCandidate", class: "no_writer", steps: ["judge_shadow.compared", "judge_shadow.skipped"], reason: IN_HAND },
  { reader: "lib/knowledge-outcome.ts:newestMeasuredLearningOutcomes", class: "union", steps: ["knowledge.measured"], through: "lib/bakeoff-trigger.ts:runDeploymentBakeoff", reason: ARCHIVED },
  { reader: "lib/ledger-projector.ts:RUN_WORKER_PROJECTION", class: "union", steps: ["worker.activity"], reason: ARCHIVED },
  { reader: "lib/ledger-union.ts:latestRetroLedgerRead", class: "union", steps: ["retro.ledger_read"], through: "lib/retro.ts:readRetroLedgerNdjson", reason: ARCHIVED },
  { reader: "lib/ledger.ts:rotateLedgerLocked", class: "union", steps: ["dispatch.ops_catalog_held"], through: "lib/daemon.ts:readRestartHistoryLines", reason: ARCHIVED },
  { reader: "lib/log-request.ts:serveHeapFold", class: "display", steps: ["serve.heap_profile_failed"], reason: "counts failed readings for a log-request answer" },
  { reader: "lib/main-entry.ts:startMainEntryWatch", class: "no_writer", steps: ["daemon.tick_phases"], reason: IN_HAND },
  { reader: "lib/measurement-cadence.ts:mintFixLineageProposals", class: "union", steps: ["fix.lineage_replay.proposal"], reason: ARCHIVED },
  { reader: "lib/measurement-cadence.ts:writeSpendPerMergedDays", class: "union", steps: ["spend.per_merged_daily"], reason: ARCHIVED },
  { reader: "lib/memory-waste.ts:foldMemoryDays", class: "union", steps: ["daemon.alive", "daemon.heap_profile", "daemon.memory", "host_memory.shared", "run.agent_wait_heap", "run.agent_wait_memory", "run_child.spawned", "serve.heap_profile", "serve.memory"], reason: ARCHIVED },
  { reader: "lib/model-adoption-gardener.ts:trialVerdicts", class: "union", steps: ["model_trial.result"], through: "lib/model-trial.ts:recordModelTrialResults", reason: ARCHIVED },
  { reader: "lib/model-trial-reviews.ts:scoreTrialReviews", class: "union", steps: ["verdict_calibration.outcome"], through: "lib/judge-calibration.ts:growPrivateRiskReplayAtMeasurement", reason: ARCHIVED },
  { reader: "lib/model-trial-reviews.ts:scoreTrialReviews", class: "union", steps: ["model_trial.review_pair"], through: "lib/model-trial.ts:recordModelTrialResults", reason: ARCHIVED },
  { reader: "lib/model-trial.ts:modelTrialPublication", class: "union", steps: ["model_trial.result"], reason: ARCHIVED },
  { reader: "lib/model-trial.ts:recordModelTrialResults", class: "union", steps: ["model_trial.result"], reason: ARCHIVED },
  { reader: "lib/model-trial.ts:evaluateModelTrial", class: "union", steps: ["implement.handed_start"], reason: ARCHIVED },
  { reader: "lib/model-trial.ts:scoreTrialBuilds", class: "union", steps: ["model_trial.build_pair"], reason: ARCHIVED },
  { reader: "lib/non-worker-verdict.ts:workerAssignmentTracker", class: "no_writer", steps: ["run.phase"], reason: IN_HAND },
  { reader: "lib/non-worker-verdict.ts:workerAssignmentTracker", class: "union", steps: ["worker.assignment"], through: "lib/adaptive-wip.ts:readFixRoundUnionRows", reason: ARCHIVED },
  { reader: "lib/now-view.ts:keepNewestTokenRefreshRows", class: "display", steps: ["github_app.token_refresh_failed", "github_app.token_refreshed"], reason: "now-page facts only" },
  { reader: "lib/operator-agent.ts:actionDecisionFromRow", class: "union", steps: ["panel.operator_agent_action_decision"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:decisionFromRow", class: "union", steps: ["panel.operator_agent_decision"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:experimentDecisionFromRow", class: "union", steps: ["panel.operator_agent_experiment_decision"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:experimentFromRow", class: "union", steps: ["panel.operator_agent_experiment"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:experimentOutcomeFromRow", class: "union", steps: ["panel.operator_agent_experiment_outcome"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:experimentRollbackFromRow", class: "union", steps: ["panel.operator_agent_experiment_rollback"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:latestConsequenceRows", class: "union", steps: ["panel.operator_agent_consequence_decision", "panel.operator_agent_consequence_preflight"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:outcomeFromRow", class: "union", steps: ["panel.operator_agent_outcome"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:promotionEventFromRow", class: "union", steps: ["panel.operator_agent_promotion_advance", "panel.operator_agent_promotion_decision", "panel.operator_agent_promotion_replay", "panel.operator_agent_promotion_rollback"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:promotionFromRow", class: "union", steps: ["panel.operator_agent_promotion"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:proposalFromRow", class: "union", steps: ["panel.operator_agent_proposal"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:proposedRequestDigest", class: "union", steps: ["panel.operator_agent_intent_plan"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:readOperatorAgentActions", class: "union", steps: ["panel.operator_agent_action", "panel.operator_agent_action_receipt"], reason: ARCHIVED },
  { reader: "lib/operator-agent.ts:settingsFromRow", class: "union", steps: ["panel.operator_agent_settings"], reason: ARCHIVED },
  { reader: "lib/operator-interventions.ts:controlCauseClass", class: "union", steps: ["fleet.pause", "fleet.resume", "recycle.invoked"], through: "lib/sre-lane.ts:routeOperatorInterventions", reason: ARCHIVED },
  { reader: "lib/operator-interventions.ts:deriveControlInterventions", class: "union", steps: ["cli.invoked", "recycle.invoked"], through: "lib/sre-lane.ts:routeOperatorInterventions", reason: ARCHIVED },
  { reader: "lib/ops-pending-wait.ts:opsPendingHoldSpans", class: "union", steps: ["dispatch.ops_catalog_held", "dispatch.ops_catalog_hold_cleared"], through: "lib/daemon.ts:readRestartHistoryLines", reason: ARCHIVED },
  { reader: "lib/orientation-cost.ts:foldTrialRows", class: "union", steps: ["implement.scope_needed"], through: "lib/digest.ts:readDigestWindow", reason: ARCHIVED },
  { reader: "lib/papercuts.ts:acceptedFilingKeys", class: "union", steps: ["task_files_landing.opened"], reason: ARCHIVED },
  { reader: "lib/papercuts.ts:findRecurrences", class: "union", steps: ["worker.papercut"], reason: ARCHIVED },
  { reader: "lib/plan-filing-lint-repair.ts:planLintRepairTriedAtHead", class: "union", steps: ["sweep.plan_lint_repair"], through: "lib/sweep.ts:readSweepRepairHistory", reason: ARCHIVED },
  { reader: "lib/plan-task-move-janitor.ts:runPlanTaskMoveTick", class: "no_writer", steps: ["complete", "copy", "held", "none", "wait"], reason: NOT_A_STEP },
  { reader: "lib/plan-task-move.ts:batchFits", class: "no_writer", steps: ["copy"], reason: NOT_A_STEP },
  { reader: "lib/plan-task-move.ts:movePlanTask", class: "no_writer", steps: ["unknown"], reason: NOT_A_STEP },
  { reader: "lib/preopen-gate.ts:applyLintPlanRecheck", class: "no_writer", steps: ["lint-plan"], reason: NOT_A_STEP },
  { reader: "lib/preopen-gate.ts:classifyGateRun", class: "no_writer", steps: ["typecheck"], reason: NOT_A_STEP },
  { reader: "lib/preopen-gate.ts:deriveLightGate", class: "no_writer", steps: ["typecheck"], reason: NOT_A_STEP },
  { reader: "lib/procedure-census.ts:isToolCall", class: "union", steps: ["worker.activity"], through: "run-task.ts:retroCommand", reason: ARCHIVED },
  { reader: "lib/product-build.ts:readTargetExecution", class: "union", steps: ["console.kick_dispatched", "console.kick_refused"], reason: ARCHIVED },
  { reader: "lib/progress-watchdog.ts:decideProgressWatchdog", class: "union", steps: ["daemon.loop_lag"], through: "run-task.ts:progressWatchdogCommand", reason: ARCHIVED },
  { reader: "lib/progress-watchdog.ts:loopResumeFromRows", class: "union", steps: ["daemon.loop_lag"], through: "run-task.ts:progressWatchdogCommand", reason: ARCHIVED },
  { reader: "lib/progress-watchdog.ts:restartBeforeRecycle", class: "union", steps: ["daemon.loop_lag"], through: "run-task.ts:progressWatchdogCommand", reason: ARCHIVED },
  { reader: "lib/progress-watchdog.ts:restartRequestFromRows", class: "union", steps: ["watchdog.restart_requested"], through: "run-task.ts:progressWatchdogCommand", reason: ARCHIVED },
  { reader: "lib/provider-routing-policy.ts:learnedReviewersFromRows", class: "union", steps: ["review.reviewer.learned_preference"], through: "lib/reviewer-accuracy-preference.ts:readReviewerAccuracyRows", reason: ARCHIVED },
  { reader: "lib/queue-judge-gardener.ts:admittedFloorEscalations", class: "union", steps: ["queue_judge.escalated", "queue_judge.escalation_closed"], reason: ARCHIVED },
  { reader: "lib/queue-judge-gardener.ts:queueJudgeInventory", class: "union", steps: ["queue_judge.escalated", "queue_judge.outcome", "queue_judge.prediction"], reason: ARCHIVED },
  { reader: "lib/read-model-consistency.ts:closeRecoveredEscalation", class: "union", steps: ["read_model.consistency", "read_model.consistency_cleared"], reason: ARCHIVED },
  { reader: "lib/recap.ts:classifyLine", class: "display", steps: ["retro.marker.advanced"], reason: "board recap since the last visit; a rotated retro row is not shown" },
  { reader: "lib/recent-projection.ts:recentEntryFromLine", class: "display", steps: ["implement.done"], reason: "recent activity entries on the board" },
  { reader: "lib/recent-projection.ts:recentEntryFromLine", class: "union", steps: ["console.kick_dispatched", "console.kick_refused"], through: "lib/product-build.ts:readTargetExecution", reason: ARCHIVED },
  { reader: "lib/recent-projection.ts:recentEntryFromLine", class: "union", steps: ["worker.activity"], through: "run-task.ts:retroCommand", reason: ARCHIVED },
  { reader: "lib/redesign-gardener.ts:opsLandingHolds", class: "union", steps: ["redesign.ops_landing_result", "redesign.ops_landing_submitted"], reason: ARCHIVED },
  { reader: "lib/replay-harness.ts:renderModelReplayComparison", class: "display", steps: ["replay.result"], reason: "a printed comparison, read from the union" },
  { reader: "lib/retro.ts:replayPassRateForCycle", class: "display", steps: ["replay.result"], reason: "retro report section only, and read through the union" },
  { reader: "lib/review-reasons-mirror.ts:failure", class: "union", steps: ["review_reasons.mirror_failed"], reason: ARCHIVED },
  { reader: "lib/review-reasons-mirror.ts:reviewsToMirror", class: "union", steps: ["review_reasons.mirrored"], reason: ARCHIVED },
  { reader: "lib/review-shadow-pairs.ts:liveShadowPairPorts", class: "union", steps: ["shadow.review.reviewer.error"], reason: ARCHIVED },
  { reader: "lib/review-shadow-pairs.ts:newlyScoredPairRows", class: "union", steps: ["review.shadow_pair.scored"], reason: ARCHIVED },
  { reader: "lib/review-shadow-pairs.ts:pairFromRows", class: "union", steps: ["review.shadow_pair"], reason: ARCHIVED },
  { reader: "lib/review-shadow-pairs.ts:pairScores", class: "union", steps: ["review.shadow_pair.scored"], reason: ARCHIVED },
  { reader: "lib/review-shadow-pairs.ts:shadowPairFromRow", class: "union", steps: ["review.shadow_pair"], reason: ARCHIVED },
  { reader: "lib/review-shadow-pairs.ts:shadowReviewOutcome", class: "union", steps: ["shadow.review.shadow_head_moved", "shadow.review.shadow_verdict"], reason: ARCHIVED },
  { reader: "lib/review-triage.ts:readReviewTriageLines", class: "display", steps: ["decision.answered", "review.verdict_conflict"], reason: "scores and measurements only" },
  { reader: "lib/review-triage.ts:reviewOutcomes", class: "display", steps: ["review.verdict_conflict"], reason: "shadow scores that nothing acts on, read from the union" },
  { reader: "lib/review-triage.ts:reviewTriageScores", class: "display", steps: ["decision.answered"], reason: "shadow scores that nothing acts on, read from the union" },
  { reader: "lib/review.ts:logProofSlotWait", class: "no_writer", steps: ["test_slot.acquired"], reason: IN_HAND },
  { reader: "lib/review.ts:recordProofCpuWait", class: "no_writer", steps: ["proof.cpu_admission_wait"], reason: IN_HAND },
  { reader: "lib/review.ts:reviewClaimHeartbeats", class: "union", steps: ["review.heartbeat"], reason: ARCHIVED },
  { reader: "lib/reviewer-accuracy-preference.ts:calibrationCases", class: "union", steps: ["review.calibration.case"], reason: ARCHIVED },
  { reader: "lib/reviewer-accuracy-preference.ts:shadowCases", class: "union", steps: ["review.shadow_pair", "review.shadow_pair.scored"], reason: ARCHIVED },
  { reader: "lib/reviewer-calibration.ts:calibrationCaseResult", class: "union", steps: ["shadow.review.shadow_verdict", "shadow.review.lane_aborted"], reason: ARCHIVED },
  { reader: "lib/reviewer-health.ts:classifyReviewerHealthRow", class: "union", steps: ["review.shadow_verdict"], reason: ARCHIVED },
  { reader: "lib/reviewer-health.ts:reviewerHealthRowFields", class: "no_writer", steps: ["review.shadow_verdict"], reason: IN_HAND },
  { reader: "lib/risk-judge-cases.ts:growRiskCases", class: "union", steps: ["verdict_calibration.outcome"], through: "lib/measurement-cadence.ts:runMeasurementCadenceReport", reason: ARCHIVED },
  { reader: "lib/routing-experiments.ts:evaluateRoutingExperiment", class: "display", steps: ["worker.attempt"], reason: "report of rmd routing-ab and the daily routing review script" },
  { reader: "lib/routing-experiments.ts:evaluateRoutingExperiment", class: "union", steps: ["worker.assignment"], reason: ARCHIVED },
  { reader: "lib/routing-policy-estimate.ts:recordRoutingPolicyEstimates", class: "union", steps: ["routing.policy.estimate"], reason: ARCHIVED },
  { reader: "lib/run-child-mode.ts:foldRunChildModeEvidence", class: "union", steps: ["daemon.start", "run_child.lost", "run_child.mode_decision", "run_child.shadow"], reason: ARCHIVED },
  { reader: "lib/run-child.ts:settleRunChildBacklog", class: "union", steps: ["run_child.lost", "run_child.shadow"], reason: ARCHIVED },
  { reader: "lib/scout-gardener.ts:isFailureShapedStep", class: "union", steps: ["inbox.draft_escalated"], reason: ARCHIVED },
  { reader: "lib/scout-repeats.ts:heldOn", class: "union", steps: ["scout.repeats_read"], through: "lib/scout-gardener.ts:scoutGardenSpec", reason: ARCHIVED },
  { reader: "lib/scout-repeats.ts:latestDays", class: "union", steps: ["scout.repeats_read"], through: "lib/scout-gardener.ts:scoutGardenSpec", reason: ARCHIVED },
  { reader: "lib/scout-repeats.ts:repeatReading", class: "union", steps: ["scout.repeats_read"], through: "lib/scout-gardener.ts:scoutGardenSpec", reason: ARCHIVED },
  { reader: "lib/script-waste.ts:foldBuildCommands", class: "union", steps: ["implement.handed_start"], reason: ARCHIVED },
  { reader: "lib/selector-shadow-gardener.ts:readSelectorShadowObservations", class: "union", steps: ["selector-shadow.observation"], reason: ARCHIVED },
  { reader: "lib/spawn-helper.ts:routedStarts", class: "display", steps: ["spawn.routed"], reason: "turns one row into its starts for a log answer, which reads the archives; no act follows" },
  { reader: "lib/spend-per-merged.ts:isSpendPerMergedInput", class: "union", steps: ["spend.per_merged_daily"], through: "lib/measurement-cadence.ts:writeSpendPerMergedDays", reason: ARCHIVED },
  { reader: "lib/spend-per-merged.ts:latestSpendPerMergedRow", class: "union", steps: ["spend.per_merged_daily"], through: "lib/measurement-cadence.ts:writeSpendPerMergedDays", reason: ARCHIVED },
  { reader: "lib/status-board.ts:boardRowFilter", class: "union", steps: ["daemon.inflight_host_lock_silent"], reason: ARCHIVED },
  { reader: "lib/status-board.ts:deriveOperatorItems", class: "display", steps: ["daemon.image_drift", "github_app.token_refresh_failed", "github_app.token_refreshed"], reason: "operator items on the board only" },
  { reader: "lib/status.ts:deriveRunState", class: "display", steps: ["implement.done", "implement.resumed", "recon.done"], reason: "sets only the shown phase and role of a run already in flight" },
  { reader: "lib/status.ts:deriveRunState", class: "no_writer", steps: ["read_model.run_worker"], reason: IN_HAND },
  { reader: "lib/status.ts:deriveRunState", class: "union", steps: ["worker.activity"], reason: ARCHIVED },
  { reader: "lib/status.ts:readSelectorShadowUnreplayable", class: "display", steps: ["selector-shadow.edge_unreplayable"], reason: "a status board section only" },
  { reader: "lib/stranded-task-detector.ts:strandedTaskDetector", class: "union", steps: ["worker_orphan_killed"], reason: ARCHIVED },
  { reader: "lib/stuck-state-gardener.ts:REFUSAL_CLASSES", class: "union", steps: ["approve.release_refused"], reason: ARCHIVED },
  { reader: "lib/stuck-state-gardener.ts:scanStuckState", class: "union", steps: ["stuck_state.cleared", "stuck_state.escalated"], reason: ARCHIVED },
  { reader: "lib/sweep-stage-regression-detector.ts:passesOf", class: "union", steps: ["sweep.full_prelude"], through: "cli/commands/daemon.ts:daemonCommand", reason: ARCHIVED },
  { reader: "lib/sweep.ts:detectStaleBody", class: "display", steps: ["sweep.stale_body_rereview"], reason: "only dedups its own queue row and log; review admission keys on the input digest" },
  { reader: "lib/sweep.ts:escalationAutoResolveFailureIssueUrls", class: "union", steps: ["escalation.auto_resolve_failed"], reason: ARCHIVED },
  { reader: "lib/sweep.ts:expeditePastWipActive", class: "union", steps: ["dispatch.expedite_past_wip", "dispatch.expedite_past_wip_settled"], reason: ARCHIVED },
  { reader: "lib/sweep.ts:expeditePastWipHistoryReader", class: "union", steps: ["dispatch.expedite_past_wip"], reason: ARCHIVED },
  { reader: "lib/sweep.ts:gateHandoffLogParser", class: "no_writer", steps: ["output", "preamble"], reason: NOT_A_STEP },
  { reader: "lib/sweep.ts:indexEscalationTriageHistory", class: "union", steps: ["escalation.auto_resolve_failed"], reason: ARCHIVED },
  { reader: "lib/sweep.ts:isChildAdmissionYield", class: "union", steps: ["sweep.fix.claim_yielded"], reason: ARCHIVED },
  { reader: "lib/sweep.ts:ledgerDependabotDeferrals", class: "display", steps: ["sweep.update_branch.dependabot_deferred"], reason: "only dedups its own row; the deferral is decided elsewhere" },
  { reader: "lib/sweep.ts:newestReviewRunRow", class: "display", steps: ["test_slot.waiting"], reason: "changes only the waiting-on text; the hold uses the newest row of any step" },
  { reader: "lib/sweep.ts:refreshHeldByFixRound", class: "display", steps: ["sweep.update_branch.skipped_fix_round"], reason: "only dedups its own row; the refresh is held either way" },
  { reader: "lib/sweep.ts:reviewSetupRefusalRecorded", class: "display", steps: ["sweep.review_setup_refused.escalated"], reason: "read only where no parked-pull-request pass is wired, which production always wires" },
  { reader: "lib/sweep.ts:runSweepPinned", class: "display", steps: ["sweep.base_fixed.inherited", "sweep.ci_shard_unowned_red.stood_down", "sweep.review_rerun_contradiction"], reason: "only stops its own note being written twice; the hold or stand-down happens either way" },
  { reader: "lib/sweep.ts:runSweepPinned", class: "transient", steps: ["sweep.owned_conflict.session_push"], reason: "read right after the dispatch that wrote it; only a comment depends on it" },
  { reader: "lib/sweep.ts:terminalUncreditableHeads", class: "union", steps: ["sweep.fix.uncreditable_head", "sweep.fix.uncreditable_head_escalated"], reason: ARCHIVED },
  { reader: "lib/task-case-file.ts:heartbeatSlots", class: "union", steps: ["worker.activity"], reason: ARCHIVED },
  { reader: "lib/task-id-reservation.ts:anchorGitFailure", class: "no_writer", steps: ["hash-object"], reason: NOT_A_STEP },
  { reader: "lib/tick-steps.ts:stuckTickStep", class: "union", steps: ["daemon.tick_step.settled", "daemon.tick_step.slow"], through: "run-task.ts:progressWatchdogCommand", reason: ARCHIVED },
  { reader: "lib/triage-lane-outcomes.ts:foldTriageLaneOutcomes", class: "display", steps: ["triage.relint", "triage.start", "triage.synthesized"], reason: "the report of the triage-outcomes command only" },
  { reader: "lib/triage.ts:refusedTriageIds", class: "union", steps: ["triage.commit_refused", "triage.refusal_cleared"], through: "run-task.ts:autoTriageRefusalHistory", reason: ARCHIVED },
  { reader: "lib/typed-answer-scores.ts:decisionAnsweredTypedAnswers", class: "display", steps: ["decision.answered"], reason: "scores and measurements only" },
  { reader: "lib/usage-telemetry.ts:accumulateUsageLine", class: "display", steps: ["implement.done"], reason: "usage charts on the analytics page" },
  { reader: "lib/usage-telemetry.ts:accumulateUsageLine", class: "union", steps: ["worker.assignment"], through: "lib/adaptive-wip.ts:readFixRoundUnionRows", reason: ARCHIVED },
  { reader: "lib/validation-memory-shadow.ts:recordValidationShadow", class: "no_writer", steps: ["memory_budget.shadow"], reason: IN_HAND },
  { reader: "lib/verdict-calibration.ts:recordedVerdictOutcomes", class: "union", steps: ["verdict_calibration.outcome"], reason: ARCHIVED },
  { reader: "lib/verdict-calibration.ts:verdictOutcomeOf", class: "union", steps: ["verdict_calibration.outcome"], reason: ARCHIVED },
  { reader: "lib/view-retirement-gate.ts:latestViewRetirementReport", class: "union", steps: ["view.retirement_gate"], reason: "read from the report's own evidence file, which keeps the newest report of each task" },
  { reader: "lib/view-retirement-gate.ts:pruned", class: "union", steps: ["serve.route_reads"], reason: ARCHIVED },
  { reader: "lib/view-retirement-gate.ts:rollupCoverage", class: "union", steps: ["serve.route_reads"], reason: ARCHIVED },
  { reader: "lib/view-retirement-gate.ts:servedSince", class: "no_writer", steps: ["serve start"], reason: "a start kept in the report's own evidence file, not a ledger step" },
  { reader: "lib/view-retirement-gate.ts:startViewRetirementGate", class: "union", steps: ["serve.route_reads", "view.retirement_gate"], reason: ARCHIVED },
  { reader: "lib/view-retirement-gate.ts:trimmed", class: "union", steps: ["view.retirement_gate"], reason: ARCHIVED },
  { reader: "lib/workflow-mining.ts:isLookStep", class: "no_writer", steps: ["<outside>"], reason: NOT_A_STEP },
  { reader: "lib/workflow-mining.ts:mineRecurringProcedures", class: "union", steps: ["worker.activity"], through: "run-task.ts:retroCommand", reason: ARCHIVED },
  { reader: "lib/workflow-mining.ts:minedRun", class: "union", steps: ["worker.activity"], through: "run-task.ts:retroCommand", reason: ARCHIVED },
  { reader: "lib/workflow-mining.ts:procedureStepsForRun", class: "union", steps: ["worker.activity"], through: "run-task.ts:retroCommand", reason: ARCHIVED },
  { reader: "run-task.ts:benchmarkRunLedgerLogger", class: "no_writer", steps: ["worker.attempt"], reason: IN_HAND },
  { reader: "run-task.ts:benchmarkRunLedgerLogger", class: "union", steps: ["worker.assignment"], reason: ARCHIVED },
  { reader: "run-task.ts:pendingReservationReaps", class: "union", steps: ["task_id.reservation_reap_pending"], reason: ARCHIVED },
  { reader: "run-task.ts:readAutoTriageRefusalRowsAsync", class: "union", steps: ["auto_triage.refusal_repeated", "triage.commit_refused", "triage.refusal_cleared"], reason: ARCHIVED },
  { reader: "run-task.ts:splitReviewerCalibrationRows", class: "union", steps: ["review.calibration.case", "review.calibration.result"], reason: ARCHIVED },
  { reader: "lib/serve-policy-convergence.ts:judgeServeSourceHandoff", class: "union", steps: ["serve.handoff_aborted", "serve.handoff_done", "serve.handoff_failed", "serve.handoff_skipped"], through: "lib/serve-policy-convergence.ts:realServePolicyDeps", reason: ARCHIVED },
  { reader: "lib/serve-policy-convergence.ts:realServePolicyDeps", class: "union", steps: ["serve.handoff_ask_acked"], reason: ARCHIVED },
];

/** Step constants the scan cannot resolve to a string. */
const UNRESOLVED: readonly string[] = [
  "lib/cpu-waste.ts:MAIN_THREAD_STEP", // DAEMON_LOOP_STALL_STEPS.cpu, which is "daemon.main_thread_cpu"; its rows come from the archives as well
];

const census = stepReadCensus(sources(REPO_ROOT));
const fixtureCensus = (files: Record<string, string>) => stepReadCensus(new Map(Object.entries(files)));

test("W1-T8621: the census names a live decision step read through a constant that rotation does not retain", () => {
  assert.ok(census.files.size > 500, "the scan read the src tree");
  assert.ok(new Set(census.reads.filter((r) => r.via !== "literal").map((r) => r.step)).size > 100, "the scan resolved constants");
  assert.deepEqual(census.unresolved, UNRESOLVED, "a step constant the scan cannot resolve hides its read");

  const step = "code_scanning.judged_false_positive";
  const without = new Set([...DECISION_RELEVANT_LEDGER_STEPS].filter((kept) => kept !== step));
  const named = censusFaults(census, without, EXEMPTIONS);
  assert.ok(named.includes(`lib/sweep.ts:codeScanningGateForHead reads ${step} through CODE_SCANNING_FALSE_POSITIVE_STEP, and rotation does not retain it`),
    named.join("\n"));

  const reads = fixtureCensus({
    "lib/steps.ts": 'export const LANE_STEP = "lane.parked";\nexport const PREFIX_STEP = "lane";\nexport const BUILT_STEP = `${PREFIX_STEP}.built`;\n',
    "lib/reader.ts": [
      "export function memberRead(rows) { return rows.some((row) => row.step === LANE_STEP); }",
      "export function builtRead(rows) { return rows.some((row) => steps.BUILT_STEP !== undefined && row.step !== BUILT_STEP); }",
      'export function bareRead({ step }) { return step === "lane.bare"; }',
      'export function caseRead(row) {\n  switch (row.step) {\n    case LANE_STEP: return 1;\n    case "lane.case": return 2;\n  }\n}',
      'export const shape = (row) => typeof row.step === "string";',
      "// row.step === LANE_STEP is prose here",
      "",
    ].join("\n"),
  });
  assert.deepEqual(reads.reads.map((r) => `${r.reader.split(":")[1]} ${r.step}`), [
    "memberRead lane.parked", "builtRead lane.built", "bareRead lane.bare", "caseRead lane.parked", "caseRead lane.case",
  ]);

  assert.deepEqual(censusFaults(census, DECISION_RELEVANT_LEDGER_STEPS, EXEMPTIONS), []);
});

test("a step tested in a log callback is the row being written, and every other read of it still counts", () => {
  const of = (src: string) => stepReadCensus(new Map([["lib/x.ts", src]])).reads.map((read) => read.step);
  assert.deepEqual(of('const log = (step, extra) => { write(step, "}"); if (step === "a.b") seen(); };'), []);
  assert.deepEqual(of('run({ log: (step: string, extra?: Row) => step === A_STEP && seen(extra) });\nconst A_STEP = "a.b";'), []);
  assert.deepEqual(of('const log = (step, extra) => { if (rows.some((row) => row.step === A_STEP)) seen(); };\nconst A_STEP = "a.b";'), ["a.b"],
    "a row read back inside the callback");
  assert.deepEqual(of('const log = (step, extra) => { write(step); };\nfor (const { step } of rows) if (step === "a.b") act();'), ["a.b"],
    "a read after the callback");
  assert.deepEqual(of('function acts(step: string, seen: number) { return step === "a.b"; }'), ["a.b"], "a function handed a step from a row");
});

test("W1-T8621: an exemption is honoured only when its class holds and a stale one fails", () => {
  const steps = 'export const LANE_STEP = "lane.parked";\n';
  const read = "export function lanes(rows) { return rows.filter((row) => row.step === LANE_STEP); }\n";
  const entry: Exemption = { reader: "lib/reader.ts:lanes", class: "union", steps: ["lane.parked"], reason: "synthetic" };
  const none: ReadonlySet<string> = new Set();
  const faults = (files: Record<string, string>, retained = none, entries = [entry]) => censusFaults(fixtureCensus(files), retained, entries);

  assert.deepEqual(faults({ "lib/reader.ts": steps + read }, new Set(["lane.parked"]), []), [], "a retained read needs no entry");
  assert.deepEqual(faults({ "lib/reader.ts": `${steps}${read}const rows = readLedgerUnionRecordsSync(dir);\n` }), []);
  assert.match(faults({ "lib/reader.ts": steps + read }).join(), /classed union, and its file opens no archive/);
  assert.match(faults({ "lib/reader.ts": `${steps}${read}export function readLedgerUnionRows() { return []; }\n` }).join(), /opens no archive/,
    "declaring a function of that name is not calling one");

  const elsewhere = { ...entry, through: "lib/loader.ts:load" };
  const loader = (body: string) => ({ "lib/reader.ts": steps + read,
    "lib/loader.ts": `export function load(dir) { return ${body}; }\nexport function other(dir) { return openLedgerUnion(dir); }\n` });
  assert.deepEqual(faults(loader("ledgerRowsFor(dir)"), none, [elsewhere]), []);
  assert.match(faults(loader("readLedgerLines(dir)"), none, [elsewhere]).join(), /lib\/loader\.ts:load opens no archive/);

  assert.match(faults({ "lib/reader.ts": steps + read }, new Set(["lane.parked"]), [{ ...entry, class: "display" }]).join(),
    /no longer reads lane\.parked unretained: remove the entry/);
  for (const { reader, reason } of EXEMPTIONS) assert.ok(reason.trim(), `${reader}: say why`);
  const keys = EXEMPTIONS.flatMap((e) => e.steps.map((step) => `${e.reader} ${step}`));
  assert.equal(new Set(keys).size, keys.length, "one entry for each read");
});

/** The step strings written more than once in a set literal: a Set drops the repeat without a word. */
function repeatedEntries(literal: string): string[] {
  const seen = new Set<string>();
  return [...literal.matchAll(/^\s*(?:"[^"\n]+",\s*)+/gm)].flatMap((line) => [...line[0].matchAll(/"([^"]+)"/g)].map((m) => m[1]!))
    .filter((step) => seen.size === seen.add(step).size);
}

test("W1-T8621: a step listed twice in DECISION_RELEVANT_LEDGER_STEPS is refused", () => {
  assert.deepEqual(repeatedEntries('  "a.one", // reader\n  "a.two", "a.one",\n  // "a.two", is prose\n'), ["a.one"]);
  const src = census.files.get("lib/ledger.ts")!;
  const from = src.indexOf("export const DECISION_RELEVANT_LEDGER_STEPS");
  const literal = src.slice(from, src.indexOf("\n]);", from));
  assert.ok((literal.match(/^\s*"/gm) ?? []).length > 300, "the literal was found");
  assert.deepEqual(repeatedEntries(literal), []);
});

/** A live ledger of `rows`, then one real rotation of it by its ordinary route. */
function rotated(t: TestContext, rows: ReadonlyArray<Record<string, unknown>>, retainedSteps?: ReadonlySet<string>): { root: string; path: string } {
  const root = ownedFixtureDir(t, "decision-step-rotation").dir;
  const path = join(root, "state", "ledger.ndjson");
  mkdirSync(dirname(path), { recursive: true });
  const noise = Array.from({ length: 400 }, (_, n) => ({ ts: new Date().toISOString(), step: "ci.polling", run_id: `noise-${n}`, detail: "x".repeat(400) }));
  writeFileSync(path, [...rows, ...noise].map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.equal(rotateLedger(path, { ceilingBytes: 100_000, smoothingWindowMs: 0, ...(retainedSteps ? { retainedSteps } : {}) }).rotated, true);
  const live = readLedgerLines(path); // ledger-read-intent: live
  assert.ok(!live.some((row) => row.step === "ci.polling"), "control: this rotation archives an unretained step");
  return { root, path };
}
const without = (...steps: string[]) => new Set([...DECISION_RELEVANT_LEDGER_STEPS].filter((step) => !steps.includes(step)));

test("W1-T8621: the stall detector still sees a quiet worker after a rotation", (t) => {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const quiet = { ts: at(90), run_id: "RUN-QUIET", task_id: "W1-T1", step: "worker.state", state: "waiting" };
  // A busy run says more than the 200 rows a step keeps, all of them newer than the quiet run's last word.
  const busy = Array.from({ length: 300 }, (_, n) => ({ ts: at(80 - n / 4), run_id: "RUN-BUSY", task_id: "W1-T2", step: "worker.state", state: "working", n }));
  const poll = (root: string, path: string) => {
    const opened: string[] = [];
    const issues = {
      ensureLabel: () => {}, listOpenByLabel: () => [], listByLabelAll: () => [], comment: () => {}, close: () => {},
      create: (issue: { title: string }) => { opened.push(issue.title); return `https://github.com/acme/repo/issues/${opened.length}`; },
    } as unknown as IssueGateway;
    mkdirSync(join(root, "state", "inflight"), { recursive: true });
    writeFileSync(join(root, "state", "inflight", "W1-T1.lock"),
      JSON.stringify({ pid: process.pid, run_id: "RUN-QUIET", host: "test-host", startedAt: at(100) }));
    runWorkerStallDetectorRung("acme", "repo", { root } as Config, path, "DAEMON", 60 * 60_000, () => {}, issues);
    return readLedgerLines(path).filter((row) => row.step === "worker.stalled").length; // ledger-read-intent: live
  };

  const kept = rotated(t, [quiet, ...busy]);
  const states = readLedgerLines(kept.path).filter((row) => row.step === "worker.state"); // ledger-read-intent: live
  assert.deepEqual(states.map((row) => [row.run_id, row.n]), [["RUN-QUIET", undefined], ["RUN-BUSY", 299]], "each run keeps its newest row only");
  assert.equal(poll(kept.root, kept.path), 1, "the quiet worker is reported");

  const again = rotated(t, readLedgerLines(kept.path)); // ledger-read-intent: live
  assert.equal(poll(again.root, again.path), 1, "and the same quiet episode is not reported again after another rotation");

  const lost = rotated(t, [quiet, ...busy], without("worker.state"));
  assert.equal(poll(lost.root, lost.path), 0, "control: without its row the quiet worker is never seen");
});

test("W1-T8621: a code-scanning ruling survives a rotation and the head is not judged again", async (t) => {
  const now = Date.now();
  const pr: OpenPrView = {
    prNumber: 8621, prUrl: "https://github.com/acme/repo/pull/8621", taskId: "W1-T8621", headRefName: "run-W1-T8621-1", reviewState: "success",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(now - 3_600_000).toISOString(), headSha: "8621aaaa",
    autoMergeArmed: false, codeqlHeadAlerts: { headSha: "8621aaaa",
      alerts: [{ alertNumber: 1, ruleId: "js/example", severity: "high", path: "src/a.ts", line: 1, message: "m" }] },
  };
  const review = { ts: new Date(now - 1_800_000).toISOString(), run_id: "REVIEW", task_id: "W1-T8621", step: "review.posted", pr_url: pr.prUrl,
    pr_number: pr.prNumber, head_sha: pr.headSha, state: "success", capped: false, plan_only: false };
  const sweep = async (path: string) => {
    let judged = 0;
    const armed: number[] = [];
    const deps: SweepDeps = {
      arm: (p) => { armed.push(p.prNumber); }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
      ledgerPath: path, runId: "SWEEP", now: () => now, appendLine: (at, line) => appendLedger(at, line as LedgerLine, { ceilingBytes: Number.MAX_SAFE_INTEGER }),
      readLedger: (at) => readLedgerLines(at), // ledger-read-intent: live
      log: () => {}, handedOffHeadJudgments: sweepModule.handedOffHeadJudgmentPool({ schedule: () => () => {} }),
      judgeCodeScanningAlerts: async () => { judged += 1; return { ruling: "false_positive", reason: "the input is a constant" }; },
      postCodeScanningRuling: () => {},
    };
    await sweepModule.runSweep([pr], deps);
    for (let turn = 0; turn < 10; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    return { judged, armed };
  };

  const first = rotated(t, [review]);
  assert.equal((await sweep(first.path)).judged, 1, "the head is judged once");
  // The rotation falls between the ruling and the arm it allows, so the arm's own row is not there yet.
  const ruled = readLedgerLines(first.path).filter((row) => row.step !== "sweep.disposed"); // ledger-read-intent: live
  assert.ok(ruled.some((row) => row.step === "code_scanning.judged_false_positive"), "and its ruling is recorded");

  assert.deepEqual(await sweep(rotated(t, ruled).path), { judged: 0, armed: [pr.prNumber] }, "after a rotation the ruling still stands");
  assert.equal((await sweep(rotated(t, ruled, without("code_scanning.judged_false_positive")).path)).judged, 1,
    "control: without its row the head is judged again");
});

test("W1-T8621: a checked proof correction is still proposed after a rotation", (t) => {
  const correction = { ts: new Date().toISOString(), run_id: "RUN-1", task_id: "W1-T1", step: "pr.open_stale_proof_amendment", guard_test: true,
    proof: "unit test: old", proposed_proof: "grep: new in test/a.test.ts", branch: "run-W1-T1-1", head_sha: "a".repeat(40) };
  const proposed = (path: string) => commentOnlyStaleProofCandidates(readLedgerLines(path), Date.now()).map((c) => c.taskId); // ledger-read-intent: live
  assert.deepEqual(proposed(rotated(t, [correction]).path), ["W1-T1"]);
  assert.deepEqual(proposed(rotated(t, [correction], without("pr.open_stale_proof_amendment")).path), [], "control: without its row it is forgotten");
  const settled = { ts: new Date().toISOString(), run_id: "D", task_id: "W1-T1", step: REFUSAL_AMENDMENT_STEP, source_run_id: "RUN-1", outcome: "drafted" };
  assert.deepEqual(proposed(rotated(t, [correction, settled]).path), [], "and one already proposed stays settled");
});
