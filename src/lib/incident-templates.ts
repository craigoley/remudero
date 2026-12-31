/**
 * lib/incident-templates.ts (W1-T13131) — the one versioned template contract incident ingest
 * (incident-events.ts) and SRE publication (sre-lane.ts) share.
 *
 * W1-T4383 grouped incidents by a fingerprint of normalised free text, and W1-T4385 published
 * scrubbed message samples into feedback. A denylist scrub misses short values (a 6-character
 * secret, a branch name, a path), so a runtime value could become both an incident's identity
 * and published bytes. This module is the boundary that replaces it: an incident's identity and
 * every byte this lane publishes come from a SOURCE-OWNED catalog entry binding a stable template
 * id to the literal message template its emitter writes, with a placeholder for EVERY
 * interpolation. A template id is resolved against this catalog; a client string is never
 * trusted because its field is named template. An event whose template is missing, unknown,
 * malformed or reported under a kind/source its entry does not declare is REFUSED before it is
 * fingerprinted or published — there is no fallback to scrubbed text and no catch-all template.
 *
 * Catalog entries and field policies are reviewed code. Never add one by copying a rendered
 * message: quote the emitter's literal and replace each interpolation with a named placeholder.
 */

import { createHash } from "node:crypto";

import { fixedClock } from "./clock.js";

/** The basis version. Folded into every fingerprint, so a legacy free-text id is never reused. */
export const INCIDENT_TEMPLATE_CONTRACT = "incident-template/v1";

/** One reviewed contract: a stable id bound to an emitter's literal message template. */
export interface IncidentTemplate {
  readonly id: string;
  /** The emitter's literal message, every interpolation replaced by a `{placeholder}`. */
  readonly literal: string;
  /** Every `{placeholder}` in {@link literal}, exactly. */
  readonly placeholders: readonly string[];
  /** The incident kinds this template may be reported under. */
  readonly kinds: readonly string[];
  /** The reporting sources this template may arrive from. */
  readonly sources: readonly string[];
  /** Static classification, published beside the template id. */
  readonly classification: string;
  /** The source file the literal is quoted from, so a reviewer can check it. */
  readonly quotedFrom: string;
  /** W1-T14647: an in-process producer writes this template and keeps its OWN fingerprint field for its other readers
   *  (a CI flake id, a cost class, a stall name hash), so the SRE lane groups its rows under
   *  {@link incidentTemplateFingerprint} instead. Absent, the lane groups by the row's own fingerprint, as before. */
  readonly groupedByTemplate?: true;
  /** W1-T17900: the placeholders whose value may be published, each with the closed policy that decides it. A policy
   *  returns the text to print, or undefined to withhold the value. Absent, the literal is printed unfilled. */
  readonly publishes?: Readonly<Record<string, (value: string) => string | undefined>>;
  /** The {@link publishes} names each listed sample event prints, in this order. */
  readonly sampleFields?: readonly string[];
}

// ── W1-T17900: what an intervention incident may say ───────────────────────────────────────────
//
// W1-T13131 withheld every value, so an intervention's body read "action={action} cause={cause}" and named nothing that
// happened. These lists are source text: a ledgered value is printed only when it equals an entry, so a value added to
// a row can never add a byte to a public repository. A new action or cause prints "withheld" until it is listed here.

/** Every action an `operator.intervention` row names: the control steps and verbs, then the pull-request surface. */
const INTERVENTION_ACTIONS: ReadonlySet<string> = new Set([
  "fleet.pause", "fleet.resume", "recycle.invoked", "dispatch.breaker_released", "automerge.hold_engaged", "automerge.hold_released",
  "cli.release", "cli.review", "cli.stop", "cli.unstop", "cli.retire", "cli.requeue", "cli.merge", "cli.approve", "cli.ratify",
  "push", "close", "unfiled-pr", "update-branch", "merge", "hand-build",
]);

/** The rung a `stood-down:rung.<name>` cause names. */
const STAND_DOWN_SITES: readonly string[] = [
  "unknown", "rung.body_coverage_contract", "rung.body_coverage_head", "rung.body_coverage_review", "rung.body_proof_repair", "rung.branch_claim",
  "rung.ci_false_block", "rung.ci_handoff", "rung.ci_red", "rung.ci_shard_inherited_tsc", "rung.empty_ci_failures", "rung.empty_commit_surface",
  "rung.empty_review_evidence", "rung.evidence_head", "rung.exhaustion", "rung.false_block", "rung.fix_push", "rung.foreign_tree",
  "rung.gate_conversation", "rung.generator_fix", "rung.head_contract", "rung.instrument_scope", "rung.merge_up_to_date", "rung.needs_design",
  "rung.needs_design_amendment", "rung.needs_design_reservation", "rung.parked", "rung.post_ci_review_source", "rung.pr_diff_unreadable",
  "rung.pre_dispatch_review", "rung.preflight", "rung.progress_redesign", "rung.proof_assertions", "rung.refused_scope", "rung.refused_twice",
  "rung.report_substituted", "rung.resolution_diff", "rung.retrigger_exhaustion", "rung.review_decision", "rung.reviewer_code_freshness",
  "rung.scope", "rung.scope_authority_unreadable", "rung.scope_contract_moved", "rung.scope_refusal", "rung.strike", "rung.unfiled_scope",
  "rung.unratified", "rung.workflow_scope",
];

/** pr-blocker.ts's blockers and owners, copied so this leaf keeps its small import closure; a test holds them equal. */
export const INTERVENTION_BLOCKERS: readonly string[] = [
  "awaiting-ci", "own-red", "base-red", "awaiting-review", "review-failed", "awaiting-arm", "armed-idle", "conflict", "strikes-exhausted",
  "escalated", "stale-reviewer-withheld", "plan-proof-unrunnable", "held-draft", "operator-hold", "security-alert-hold", "security-unknown-hold", "other",
];
export const INTERVENTION_BLOCKER_OWNERS: readonly string[] = [
  "ci", "fix-lane", "main-health", "review-lane", "arm", "armed-idle-merge", "conflict-rebase", "strike-ladder", "none", "deploy-freshness",
  "plan-repair", "ready-draft", "operator", "security-policy",
];

/** What a hand-run verb's cause says when no fleet record explains it; the last three are W1-T17899's. */
const CLI_CAUSES: readonly string[] = [
  "no-recorded-cause", "pull-request-has-no-recorded-disposition", "pull-request-disposition-unread", "task-has-no-recorded-breaker",
];

/** Each cause family, with the closed second part it may carry. A family whose second part is a stated reason (a pause, an
 *  auto-merge hold, a refused commit) lists none: "no-reason" is what a person's typed "no reason" becomes too, so printing
 *  it would let the reason they gave change the body. */
const INTERVENTION_CAUSE_FAMILIES: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ["stood-down", STAND_DOWN_SITES],
  ["commit-refused", []],
  ["fixed-still-red", []], ["same-red-set", []], ["flake-repeated", []], ["fix-outcome", ["unstated"]],
  ["fleet-run", ["failed", "no_pr", "blocked", "blocked_inflight"]],
  ...INTERVENTION_BLOCKERS.map((blocker) => [blocker, INTERVENTION_BLOCKER_OWNERS] as [string, readonly string[]]),
  ["undisposed", ["none"]], ["none", ["none"]],
  ["hold-ended", ["unrecorded-hold"]], ["automation-pause", []], ["foreign-pause", []], ["hand-pause", []],
  ["hand-recycle", []], ["breaker", ["unclassified", "unverified", "not-tripped"]], ["automerge-hold", []],
  ...[...INTERVENTION_ACTIONS].filter((action) => action.startsWith("cli."))
    .map((action) => [`cli-${action.slice(4)}`, CLI_CAUSES] as [string, readonly string[]]),
]);

/** The cause family of a `cause_class`: its listed first part, and its second when that is listed too. The rest of the
 *  class is free text and is dropped. */
export function publishableInterventionCause(value: string): string | undefined {
  const [family, ...rest] = value.split(":");
  const details = INTERVENTION_CAUSE_FAMILIES.get(family);
  if (details === undefined) return undefined;
  const detail = rest.join(":");
  const listed = details.find((d) => detail === d || detail.startsWith(`${d}:`));
  return listed === undefined ? family : `${family}:${listed}`;
}

const INTERVENTION_SURFACES: ReadonlySet<string> = new Set(["control", "pr"]);
const listed = (values: ReadonlySet<string>) => (value: string): string | undefined => values.has(value) ? value : undefined;
/** `pr#<number>`; the `@<ref>` a pull-request row appends (a sha, a branch) is dropped. */
const pullRequestTarget = (value: string): string | undefined => /^(pr#[1-9]\d{0,6})(?:@.*)?$/s.exec(value)?.[1];

// ── W1-T18463: what a flow incident may say ────────────────────────────────────────────────────
//
// A flow finding's subject holds free text (a pause's reason, a session name) beside names our own code wrote. Only the
// second kind is printed, and only when it equals an entry below. Each list copies its producer's, so this leaf keeps
// its small import closure; a test holds the copies equal. A new name prints its family alone, or "withheld".

/** idle-lane-accounting.ts's causes. */
export const FLOW_IDLE_CAUSES: readonly string[] = [
  "wip_limit", "memory", "pause", "operator_pause", "recycle_drain", "freshness_drain", "phase_bound", "boot_gate", "governor", "restart",
  "value_refusal", "claim_race", "capacity_headroom", "selection_empty", "unknown",
];
/** The stages a full sweep times before and around its walk. */
const FLOW_SWEEP_STAGES: readonly string[] = [
  "base_delta_local", "behind_main", "branch_reap", "claim", "credit_backfill", "credit_candidates", "escalation_answers", "escalation_reconcile",
  "escalation_triage", "fan_out_end", "fan_out_start", "hand_fix_read", "head_read", "heap_shadow", "heap_telemetry", "inbox_draft",
  "inflight_lock_sweep", "loop_history", "loop_ledger_read", "main_health", "merge_probes", "mount_recommender", "open_pr_views",
  "post_fix_reverification", "pr_terminal", "release_decisions", "restart_history", "run_sweep", "stage_watch", "stale_gate_workflows",
  "start_check", "tick_read", "tmp_sweep", "triage_evidence", "unit_collection", "unit_scoring", "updated_for_workflow", "walk",
  "worker_stall_detector", "worker_tail_sweep", "worktree_reap",
];
/** stranded-task-detector.ts's causes: the two it counts from a step, then every class its `nonWorkerVerdictClass` returns. */
export const FLOW_STRANDED_CAUSES: readonly string[] = [
  "lifetime_infra_only", "orphaned", "yield", "handoff", "restart_checkpoint", "claim_race", "output_budget", "node_modules",
  "proof_inconclusive", "proof_collected_nothing", "push_auth_refused", "git_fetch", "toolchain",
];
/** foreign-pause-detector.ts's setter classes. */
export const FLOW_SETTER_CLASSES: readonly string[] = [
  "daemon", "host-recycle", "human-at-a-terminal", "agent-session", "remote-non-interactive", "host-automation", "unverified",
];
/** The populations a finding is judged against, besides the idle causes. */
export const FLOW_POPULATIONS: readonly string[] = ["all-cause", "stranded-span", "pass-over", "automation-pause", "all-pause", "sweep-stage"];

/** Each finding family, with the second parts its name may carry. */
const FLOW_FINDINGS: ReadonlyMap<string, readonly string[]> = new Map([
  ["idle-capacity", FLOW_IDLE_CAUSES], ["sweep-stage-regression", FLOW_SWEEP_STAGES], ["stranded-task", []], ["foreign-pause", []],
]);

/** A finding's name: its listed family, and its second part when that is listed too. */
export function publishableFlowFinding(value: string): string | undefined {
  const [family, ...rest] = value.split(":");
  const details = FLOW_FINDINGS.get(family);
  if (details === undefined) return undefined;
  return details.includes(rest.join(":")) ? value : family;
}

const COUNT = "[0-9]{1,9}";
/** The `key=value` tokens of a finding's subject that may be printed, each with its closed shape. The task id is a core
 *  one: those are public, and another catalog's prefix is not listed. */
const FLOW_SUBJECT_TOKENS: ReadonlyArray<readonly [string, (value: string) => boolean]> = [
  ["task", (v) => /^W1-T[0-9]{1,6}$/.test(v)],
  ["stage", (v) => FLOW_SWEEP_STAGES.includes(v)],
  ["causes", (v) => v.split(",").every((part) => {
    const [cause, count, ...more] = part.split(":");
    return more.length === 0 && FLOW_STRANDED_CAUSES.includes(cause) && new RegExp(`^${COUNT}$`).test(count ?? "");
  })],
  ["breaker", (v) => v === "tripped" || v === "clear"],
  ["passed_over", (v) => new RegExp(`^${COUNT}$`).test(v)],
  ["actor_class", (v) => FLOW_SETTER_CLASSES.includes(v)],
  ["since", (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)],
];

/** The printable tokens of a finding's subject. A detector writes each value without whitespace, so a token is whole. */
export function publishableFlowSubject(value: string): string | undefined {
  const tokens = value.split(/\s+/);
  const shown = FLOW_SUBJECT_TOKENS.flatMap(([key, allowed]) => {
    const found = tokens.filter((token) => token.startsWith(`${key}=`)).map((token) => token.slice(key.length + 1));
    return found.length === 1 && allowed(found[0]) ? [`${key}=${found[0]}`] : [];
  });
  return shown.length === 0 ? undefined : shown.join(" ");
}

const FLOW_POPULATION_NAMES: ReadonlySet<string> = new Set([...FLOW_POPULATIONS, ...FLOW_IDLE_CAUSES]);
/** A finite measurement, to two decimals. */
const measurement = (value: string): string | undefined => value.trim() !== "" && Number.isFinite(Number(value)) ? String(Math.round(Number(value) * 100) / 100) : undefined;

// PRIMARY CONTROL: the longest template id the resolver accepts; a longer one is refused as malformed.
export const INCIDENT_TEMPLATE_ID_MAX_CHARS = 128;
const TEMPLATE_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const PLACEHOLDER_PATTERN = /\{([a-z_]+)\}/g;

/** The SRE lane's own flow and intervention producers, which never pass through HTTP ingest. */
const SRE_LANE_SOURCE = "sre-lane";

/** W1-T14647: an incident-invariants.ts rule's entry. The rule id is its name, and the gateway's serve timer writes it. */
function invariant(rule: string, literal: string, placeholders: readonly string[], quotedFrom = "src/lib/incident-invariants.ts"): IncidentTemplate {
  return {
    id: `invariant.${rule}`, literal, placeholders, kinds: ["invariant"], sources: ["gateway"],
    classification: `invariant.${rule}`, quotedFrom, groupedByTemplate: true,
  };
}

/** One of the Console's report kinds; its instrumentation.ts and app/api/console/errors/route.ts send these ids. */
function consoleReport(id: string, kinds: readonly string[], literal: string): IncidentTemplate {
  return { id, literal, placeholders: ["name", "route", "sha"], kinds, sources: ["console"], classification: id, quotedFrom: "src/lib/incident-templates.ts" };
}

/** W1-T14647: one pr-stage-stall stage's entry; sweep.ts writes `pr=<n> <stage>: <diagnosis>` under kind flow. */
function prStageStall(id: string): IncidentTemplate {
  return {
    id, literal: "pr={pr} {blocker}: {diagnosis}", placeholders: ["pr", "blocker", "diagnosis"], kinds: ["flow"], sources: ["daemon"],
    classification: id, quotedFrom: "src/lib/sweep.ts", groupedByTemplate: true,
  };
}

/** W1-T14647: one fleet-reconciler pipeline's escalated gap; sweep.ts writes `<desired>: <reason> (<target>)`. */
function reconcileGap(id: string): IncidentTemplate {
  return {
    id, literal: "{desired}: {reason} ({target})", placeholders: ["desired", "reason", "target"], kinds: ["invariant"], sources: ["daemon"],
    classification: id, quotedFrom: "src/lib/sweep.ts", groupedByTemplate: true,
  };
}

export const INCIDENT_TEMPLATE_CATALOG: readonly IncidentTemplate[] = [
  {
    id: "service.internal-error",
    literal: "internal_error",
    placeholders: [],
    kinds: ["http_5xx"],
    sources: ["gateway", "daemon"],
    classification: "service.dispatch-failure",
    quotedFrom: "src/lib/service.ts",
  },
  {
    id: "board.status-unavailable",
    literal: "board_unavailable",
    placeholders: [],
    kinds: ["http_5xx"],
    sources: ["console", "gateway", "daemon"],
    classification: "board.snapshot-unavailable",
    quotedFrom: "src/lib/board.ts",
  },
  // The Console's own error reports. It is another repository, so each literal is composed here from the fields its report
  // carries, and says where those fields can be read: the ledger holds them, and a published body never prints them.
  consoleReport("console.server-error", ["exception", "http_5xx"],
    "the Console's server failed to answer: error={name} route={route} build={sha} — read these on the incident.event rows of this fingerprint"),
  consoleReport("console.browser-error", ["exception", "http_5xx"],
    "a Console page failed in the browser: error={name} route={route} build={sha} — read these on the incident.event rows of this fingerprint"),
  consoleReport("console.browser-latency", ["latency"],
    "a Console page was slow in the browser: measure={name} route={route} build={sha} — read these on the incident.event rows of this fingerprint"),
  // ── W1-T14647: the fleet's own in-process producers, one entry per producer and rule ──
  // Each literal is quoted from its emitter with every interpolation (a conditional suffix included) a placeholder.
  invariant("dispatch-stall", "dispatch hold rows={held}, implement run starts={implement_starts}, fulfilled dispatches={fulfilled}",
    ["held", "implement_starts", "fulfilled"]),
  invariant("repeated-refusal", "{step} reason={reason} x{count}", ["step", "reason", "count"]),
  invariant("loop-lag", "p99={worst_lag}ms over {samples} sample(s), bound={bound}ms{stall}{top}",
    ["worst_lag", "samples", "bound", "stall", "top"]),
  invariant("no-merges-with-green-queue", "green-queued={green_queued}{named}, merges={merges}", ["green_queued", "named", "merges"]),
  invariant("serve-memory-headroom",
    "headroom at most {headroom}% over {samples} sample(s), below {bound}%; reliefs={reliefs}; last rss={rss_bytes} unattributed={unattributed_bytes}",
    ["headroom", "samples", "bound", "reliefs", "rss_bytes", "unattributed_bytes"]),
  invariant("daemon-loop-silent", "no daemon.* row in {rows} row(s); newest step={newest_step}", ["rows", "newest_step"]),
  invariant("serve-cpu-budget", "steady {steady} cores (previous hour {previous}), budget {budget}; top: {top}",
    ["steady", "previous", "budget", "top"]),
  invariant("serve-memory-relief",
    "serve relieved memory on {streak} consecutive samples; headroom={headroom}% of {limit_bytes} bytes, rss={rss_bytes}; last relief: {reliefs}",
    ["streak", "headroom", "limit_bytes", "rss_bytes", "reliefs"], "src/lib/serve-memory.ts"),
  invariant("serve-memory-dip",
    "serve's container was down to {lowest_bytes} of {limit_bytes} bytes; sampled free={free_bytes}, child swap={swap_bytes}, child peak above sample={peak_gap_bytes}, rss={rss_bytes}",
    ["lowest_bytes", "limit_bytes", "free_bytes", "swap_bytes", "peak_gap_bytes", "rss_bytes"], "src/lib/serve-memory.ts"),
  invariant("serve-handoff-memory-dip",
    "serve's container was down to {free_bytes} free bytes, limit {limit_bytes}, while two servers ran; ended with {step} for {sha}",
    ["free_bytes", "limit_bytes", "step", "sha"]),
  invariant("serve-swap-probe", "{diagnosis}", ["diagnosis"]),
  invariant("ledger-rotation-full",
    "the live ledger holds {protected_bytes} bytes no rotation may drop, over its limit of {limit_bytes}; largest steps: {steps}",
    ["protected_bytes", "limit_bytes", "steps"]),
  invariant("ledger-archives-reread",
    "log archives are unpacked again and again; packed GiB an hour by reader: {readers}; line: {line}", ["readers", "line"]),
  invariant("light-pass-left-work",
    "core went on without {pieces} piece(s) of light pass work that never settled; last: waited {minutes} min on {waits}",
    ["pieces", "minutes", "waits"]),
  invariant("error-reports-refused",
    "core refused {refused} error report(s); first: source={source} kind={kind} reason={reason}. A refused report is lost: its sender must name a template of incident-templates.ts",
    ["refused", "source", "kind", "reason"]),
  invariant("model-trial-fault", "model trial {trial} cannot decide: {fault}", ["trial", "fault"], "src/lib/model-trial-health.ts"),
  {
    id: "ci.test-failure", literal: "{title}", placeholders: ["title"], kinds: ["test_failure"], sources: ["ci"],
    classification: "ci.test-failure", quotedFrom: "src/lib/ci-incidents.ts", groupedByTemplate: true,
  },
  {
    id: "ci.flake", literal: "{title}", placeholders: ["title"], kinds: ["flake"], sources: ["ci"],
    classification: "ci.flake", quotedFrom: "src/lib/ci-incidents.ts", groupedByTemplate: true,
  },
  {
    id: "anomaly.cost",
    literal: "task {task_id} (run {run_id}) cost ${cost_usd} against class \"{task_class}\"'s median ${median_cost_usd} (×{multiplier}, n={sample_size}{excluded})",
    placeholders: ["task_id", "run_id", "cost_usd", "task_class", "median_cost_usd", "multiplier", "sample_size", "excluded"],
    kinds: ["anomaly"], sources: ["daemon"], classification: "anomaly.cost", quotedFrom: "src/lib/cost-anomaly.ts", groupedByTemplate: true,
  },
  {
    id: "anomaly.running-long",
    literal: "task {task_id} (run {run_id}) has run {elapsed_ms}ms against class \"{task_class}\"'s median {median_ms}ms (×{multiplier}, n={sample_size}{excluded})",
    placeholders: ["task_id", "run_id", "elapsed_ms", "task_class", "median_ms", "multiplier", "sample_size", "excluded"],
    kinds: ["anomaly"], sources: ["daemon"], classification: "anomaly.running-long", quotedFrom: "src/lib/cost-anomaly.ts", groupedByTemplate: true,
  },
  {
    id: "read-model.view-unpublished",
    literal: "read-model unit {where} has worked {windows} view_builds windows without a ready build call; its longest healthy run is {healthy_run}{cpu}. " +
      "Its stepped prepare is not finishing: read its read_model.slow_view stages.",
    placeholders: ["where", "windows", "healthy_run", "cpu"],
    kinds: ["read_model.view_unpublished"], sources: ["daemon"], classification: "read-model.view-unpublished",
    quotedFrom: "src/lib/read-model-worker.ts", groupedByTemplate: true,
  },
  // One per pr-stage-stall stage (pr-blocker.ts's PR_BLOCKERS): the stage is the template, the PR and diagnosis values.
  prStageStall("pr-stage-stall.awaiting-ci"),
  prStageStall("pr-stage-stall.own-red"),
  prStageStall("pr-stage-stall.base-red"),
  prStageStall("pr-stage-stall.awaiting-review"),
  prStageStall("pr-stage-stall.review-failed"),
  prStageStall("pr-stage-stall.awaiting-arm"),
  prStageStall("pr-stage-stall.armed-idle"),
  prStageStall("pr-stage-stall.conflict"),
  prStageStall("pr-stage-stall.strikes-exhausted"),
  prStageStall("pr-stage-stall.escalated"),
  prStageStall("pr-stage-stall.stale-reviewer-withheld"),
  prStageStall("pr-stage-stall.plan-proof-unrunnable"),
  prStageStall("pr-stage-stall.held-draft"),
  prStageStall("pr-stage-stall.operator-hold"),
  prStageStall("pr-stage-stall.security-alert-hold"),
  prStageStall("pr-stage-stall.security-unknown-hold"),
  prStageStall("pr-stage-stall.other"),
  // One per state-reconciler.ts pipeline, then the reconciler's unreadable-history refusal.
  reconcileGap("reconcile.ci"),
  reconcileGap("reconcile.image"),
  reconcileGap("reconcile.deploy"),
  reconcileGap("reconcile.failure-latch"),
  {
    id: "reconcile.unreadable",
    literal: "{reason} — the fleet reconciler repairs nothing until it can read its history; move the named file out of the state dir ({state_dir})",
    placeholders: ["reason", "state_dir"],
    kinds: ["invariant"], sources: ["daemon"], classification: "reconcile.unreadable", quotedFrom: "src/lib/sweep.ts", groupedByTemplate: true,
  },
  {
    id: "sre-lane.flow-finding",
    // W1-T18463: composed here from the row's own fields: four detectors write four messages, and each holds free text.
    literal: "finding={finding} subject={subject} population={population} measured={measured} bound={bound} — above the fleet's own history (idle slot minutes, stranded minutes, starts passed over or sweep stage milliseconds)",
    placeholders: ["finding", "subject", "population", "measured", "bound"],
    kinds: ["flow"],
    sources: [SRE_LANE_SOURCE],
    classification: "sre-lane.fleet-flow",
    quotedFrom: "src/lib/incident-templates.ts",
    publishes: {
      finding: publishableFlowFinding, subject: publishableFlowSubject, population: listed(FLOW_POPULATION_NAMES),
      measured: measurement, bound: measurement,
    },
    sampleFields: ["finding", "subject", "measured"],
  },
  {
    id: "sre-lane.intervention",
    literal: "surface={surface} action={action} target={target} actor={actor} cause={cause}{file} — a hand action answered a fleet state no lane resolved",
    placeholders: ["surface", "action", "target", "actor", "cause", "file"],
    kinds: ["intervention"],
    sources: [SRE_LANE_SOURCE],
    classification: "sre-lane.operator-intervention",
    quotedFrom: "src/lib/operator-interventions.ts",
    publishes: {
      surface: listed(INTERVENTION_SURFACES), action: listed(INTERVENTION_ACTIONS),
      target: pullRequestTarget, cause: publishableInterventionCause,
    },
    sampleFields: ["action", "target", "cause"],
  },
];

/** The SRE lane's own producers write no template id: their rows are bound here, by reviewed code, to their entry. */
const LANE_OWNED_TEMPLATE_IDS: Readonly<Record<string, string>> = {
  flow: "sre-lane.flow-finding",
  intervention: "sre-lane.intervention",
};

/** The template id this lane's own flow/intervention producer is bound to, or undefined for any other row. A row
 *  naming no source is an in-process event of this lane: HTTP ingest refuses both kinds, and it always names one. */
export function laneOwnedIncidentTemplateId(source: unknown, kind: unknown): string | undefined {
  if ((source !== undefined && source !== SRE_LANE_SOURCE) || typeof kind !== "string") return undefined;
  return Object.hasOwn(LANE_OWNED_TEMPLATE_IDS, kind) ? LANE_OWNED_TEMPLATE_IDS[kind] : undefined;
}

/** Every problem with a catalog's shape — an empty list means each entry is well formed and unique. */
export function incidentTemplateCatalogProblems(catalog: readonly IncidentTemplate[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const entry of catalog) {
    if (!isWellFormedTemplateId(entry.id)) problems.push(`${entry.id}: malformed id`);
    if (seen.has(entry.id)) problems.push(`${entry.id}: declared twice`);
    seen.add(entry.id);
    const used = [...entry.literal.matchAll(PLACEHOLDER_PATTERN)].map((m) => m[1]);
    if (used.join("\u0000") !== entry.placeholders.join("\u0000")) problems.push(`${entry.id}: placeholders do not match the literal`);
    if (entry.kinds.length === 0 || entry.sources.length === 0) problems.push(`${entry.id}: declares no kind or source`);
  }
  return problems;
}

function isWellFormedTemplateId(value: string): boolean {
  return value.length > 0 && value.length <= INCIDENT_TEMPLATE_ID_MAX_CHARS && TEMPLATE_ID_PATTERN.test(value);
}

// ── resolve ───────────────────────────────────────────────────────────────────────────────────

export type IncidentTemplateRefusalReason = "missing" | "malformed" | "unknown" | "mismatched";
export const INCIDENT_TEMPLATE_REFUSAL_REASONS: readonly IncidentTemplateRefusalReason[] = ["missing", "malformed", "unknown", "mismatched"];

export type IncidentTemplateResolution =
  | { ok: true; template: IncidentTemplate }
  | { ok: false; reason: IncidentTemplateRefusalReason };

/**
 * Resolve an emitter's template id against the source-owned catalog. Missing (absent or null), malformed (not a
 * well-formed id string), unknown (no catalog entry) and mismatched (the entry does not declare this kind, or a
 * named source) are each refused — never defaulted, never matched loosely.
 */
export function resolveIncidentTemplate(
  input: { templateId: unknown; kind: string; source?: string },
  catalog: readonly IncidentTemplate[] = INCIDENT_TEMPLATE_CATALOG,
): IncidentTemplateResolution {
  const id = input.templateId;
  if (id === undefined || id === null) return { ok: false, reason: "missing" };
  if (typeof id !== "string" || !isWellFormedTemplateId(id)) return { ok: false, reason: "malformed" };
  const template = catalog.find((entry) => entry.id === id);
  if (template === undefined) return { ok: false, reason: "unknown" };
  if (!template.kinds.includes(input.kind)) return { ok: false, reason: "mismatched" };
  if (input.source !== undefined && !template.sources.includes(input.source)) return { ok: false, reason: "mismatched" };
  return { ok: true, template };
}

/** Counts of the refusal rows a ledger holds: the ingest route's (`incident.refused`, one `incident.refused_sampled` per
 *  capped window) and the SRE lane's own (`sre_lane.template_refused`, `sre_lane.template_refusals_unread`). */
export interface IncidentRefusalSummary {
  ingestRefused: number;
  ingestSampledWindows: number;
  laneCountedPasses: number;
  laneMemoryUnread: number;
}

/** Read the refusal rows out of ledger rows, counting by step only: no row's payload is carried out. */
export function summarizeIncidentRefusalRows(rows: ReadonlyArray<Readonly<Record<string, unknown>>>): IncidentRefusalSummary {
  const summary: IncidentRefusalSummary = { ingestRefused: 0, ingestSampledWindows: 0, laneCountedPasses: 0, laneMemoryUnread: 0 };
  for (const row of rows) {
    switch (row.step) {
      case "incident.refused": summary.ingestRefused += 1; break;
      case "incident.refused_sampled": summary.ingestSampledWindows += 1; break;
      case "sre_lane.template_refused": summary.laneCountedPasses += 1; break;
      case "sre_lane.template_refusals_unread": summary.laneMemoryUnread += 1; break;
      default: break;
    }
  }
  return summary;
}

// ── identity ──────────────────────────────────────────────────────────────────────────────────

/** The fingerprint basis: the contract version, the template's id and literal, its classification and the kind
 *  (an enum the template declares). No rendered message, interpolation value, name, route or frame. */
export function incidentTemplateFingerprintBasis(template: IncidentTemplate, kind: string): string {
  return [INCIDENT_TEMPLATE_CONTRACT, template.id, template.literal, template.classification, kind].join("\u0000");
}

export function incidentTemplateFingerprint(template: IncidentTemplate, kind: string): string {
  return createHash("sha256").update(incidentTemplateFingerprintBasis(template, kind), "utf8").digest("hex");
}

// ── publication ───────────────────────────────────────────────────────────────────────────────

const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const DEPLOY_SHA_PATTERN = /^[0-9a-f]{7,40}$/;
const SUSPECT_PR_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+$/;

/** Named policy: a published fingerprint is 64 lower-case hex characters. */
export function isPublishableIncidentFingerprint(value: unknown): value is string {
  return typeof value === "string" && FINGERPRINT_PATTERN.test(value);
}

/** Named policy: a deploy sha is published only as 7-40 lower-case hex characters. */
export function isPublishableDeploySha(value: unknown): value is string {
  return typeof value === "string" && DEPLOY_SHA_PATTERN.test(value);
}

/** Named policy: a suspect commit is published only as a github.com pull-request url. */
export function isPublishableSuspectPr(value: unknown): value is string {
  return typeof value === "string" && SUSPECT_PR_PATTERN.test(value);
}

/** The only facts a published incident body is built from, each named. */
export interface IncidentPublicationFacts {
  fingerprint: string;
  template: IncidentTemplate;
  kind: string;
  sources: readonly string[];
  count: number;
  firstSeenMs: number;
  lastSeenMs: number;
  burnPerHour: number;
  deployShas: readonly string[];
  suspectPrs: readonly string[];
  /** W1-T17900: raw field values of the incident's events, oldest first. Only a template that declares
   *  {@link IncidentTemplate.publishes} prints any of them, and only through its policies. */
  samples?: readonly IncidentSample[];
}

/** One event's raw values, by placeholder name. Unchecked: {@link renderIncidentPublication} applies the policies. */
export interface IncidentSample { readonly atMs: number; readonly values: Readonly<Record<string, string>> }

// PRIMARY CONTROL: how many sample events a published body lists, newest last.
export const INCIDENT_SAMPLE_EVENTS = 3;
// PRIMARY CONTROL: how many distinct values one placeholder prints before "and N more".
const INCIDENT_FIELD_VALUES = 10;
const WITHHELD = "withheld";

function published(template: IncidentTemplate, sample: IncidentSample, name: string): string {
  const value = sample.values[name];
  return (value === undefined ? undefined : template.publishes?.[name]?.(value)) ?? WITHHELD;
}

/** The literal with each placeholder filled by its published values, so a reader never sees a bare `{placeholder}`. */
function filledLiteral(template: IncidentTemplate, samples: readonly IncidentSample[]): string {
  return template.literal.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    // An undeclared placeholder is optional text of the emitter ("{file}"), so it is named rather than run into its neighbour.
    if (template.publishes?.[name] === undefined && !template.literal.includes(`${name}={${name}}`)) return ` ${name}=${WITHHELD}`;
    const values = [...new Set(samples.map((sample) => published(template, sample, name)))];
    const shown = values.length === 0 ? [WITHHELD] : values.slice(-INCIDENT_FIELD_VALUES);
    return shown.join(", ") + (values.length > shown.length ? ` and ${values.length - shown.length} more` : "");
  });
}

function sampleLines(template: IncidentTemplate, samples: readonly IncidentSample[]): string[] {
  const shown = samples.filter((sample) => Number.isFinite(sample.atMs)).slice(-INCIDENT_SAMPLE_EVENTS);
  return ["Sample events:", ...(shown.length === 0 ? ["  (none readable)"] : shown.map((sample) =>
    `  - ${fixedClock(sample.atMs).iso()} ${(template.sampleFields ?? []).map((name) => `${name}=${published(template, sample, name)}`).join(" ")}`))];
}

/**
 * The feedback body for one eligible incident, built from the resolved literal template and the named safe fields
 * only. A kind or source the template does not declare, a deploy sha or a suspect PR outside its policy, is withheld.
 * Throws on an unpublishable fingerprint: the caller refuses such a row before it gets here.
 */
export function renderIncidentPublication(facts: IncidentPublicationFacts): string {
  if (!isPublishableIncidentFingerprint(facts.fingerprint)) throw new Error("incident fingerprint is not publishable");
  const { template } = facts;
  const kind = template.kinds.includes(facts.kind) ? facts.kind : "withheld";
  const sources = [...new Set(facts.sources.filter((s) => template.sources.includes(s)))];
  const shas = [...new Set(facts.deployShas.filter(isPublishableDeploySha))];
  const prs = [...new Set(facts.suspectPrs.filter(isPublishableSuspectPr))];
  const count = Number.isSafeInteger(facts.count) && facts.count >= 0 ? facts.count : 0;
  const burn = Number.isFinite(facts.burnPerHour) ? facts.burnPerHour.toFixed(2) : "0.00";
  return [
    `Incident ${facts.fingerprint.slice(0, 12)}: ${kind} template ${template.id}`,
    `Template contract: ${INCIDENT_TEMPLATE_CONTRACT}`,
    ...(template.publishes === undefined ? [`Message template: ${template.literal}`]
      : [`Message: ${filledLiteral(template, facts.samples ?? [])}`]),
    `Classification: ${template.classification}`,
    `Source(s): ${sources.length ? sources.join(", ") : "withheld"}`,
    `First seen: ${fixedClock(facts.firstSeenMs).iso()}`,
    `Last seen: ${fixedClock(facts.lastSeenMs).iso()}`,
    `Count: ${count}, burn: ${burn}/hr`,
    `Deploy sha(s): ${shas.length ? shas.join(", ") : "unknown"}`,
    "Suspect commits (merged pull requests touching the incident's in-app frames):",
    ...(prs.length ? prs.map((p) => `  - ${p}`) : ["  (none found)"]),
    ...(template.publishes === undefined ? [] : sampleLines(template, facts.samples ?? [])),
  ].join("\n");
}
