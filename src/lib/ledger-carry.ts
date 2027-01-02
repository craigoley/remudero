/**
 * WHAT A ROTATION CARRIES, DERIVED FROM THE READERS OF THE CARRIED ROWS (E6, 2026-10-02).
 *
 * MEASURED on the fleet host: the carried core rotateLedger wrote back was 3,817,087 bytes, 91% of
 * the 4 MiB ceiling, so each rotation left ~0.38 MB of room and the live file rotated every ~5 min
 * (243 archives on 10-01..10-02). Of that core, 699 KB of `sweep.disposed` belonged to 719 PRs
 * already merged (191 of 761 swept PRs carry a recorded merge fact), 137 KB was 200 `main.health.observed` rows and 93 KB was 200 `dep-review.decided`
 * rows (188 of them re-decisions of two PRs). Every pruned row was archived when it first arrived
 * (delta archiving), so a union reader still sees it; only the live file drops it.
 */

import { systemClock } from "./clock.js";

/** The rotation's parsed row, structurally — ledger.ts's own `ParsedLedgerLine` satisfies it. */
export interface CarriedRow {
  json?: Record<string, unknown>;
  step?: string;
}

export const SWEEP_OPEN_PRS_STEP = "sweep.open_prs";
/** W1-T20684: the merged pull requests (`merged`, numbers of `repo`) that live rows a merge ends still name although the row
 *  that recorded the merge has left by its step's count. runPrTerminalReconcile writes it; {@link pruneCarriedRows} reads it. */
export const SWEEP_MERGED_PRS_STEP = "sweep.merged_prs";
/** W1-T20050: the most review judge calls that ever ran at once with no refusal among them, where the provider bound starts
 *  (sweep.ts's seedReviewProviderBound). While this row is in the live log, no old call is kept to work that number out. */
export const REVIEW_PROVIDER_SEED_STEP = "review.provider_bound_seed";

/** The distinct outcomes a row's entries carry, as one key. */
const outcomeSet = (entries: unknown): string => JSON.stringify([...new Set((Array.isArray(entries) ? entries : [])
  .map((entry: { outcome?: unknown } | null) => String(entry?.outcome)))].sort());

/**
 * Steps whose every reader takes only the NEWEST row for a key, so older rows for that key are
 * never read from the live file. `main.health.observed`: sweep.ts `mainLatestRunFromLedger` keeps
 * the last row over the whole file. `dep-review.decided`: the sweep's `depReview` seam reads
 * `.at(-1)` for its `dep-review-PR<n>` task. W1-T17990: `dispatch.cost_of_delay.*` rows name every unscored task;
 * run-task.ts `dispatchValueContextForSelection` and queue-judge-gardener.ts read only the newest. No code reads a
 * `plan.move.stand_down` row (W1-T14448 keeps the live file showing why the mover last stood down): newest per reason.
 */
export const LATEST_ROW_LEDGER_STEPS: ReadonlyMap<string, (row: Record<string, unknown>) => string> = new Map([
  [SWEEP_OPEN_PRS_STEP, (row: Record<string, unknown>) => String(row.repo)],
  [SWEEP_MERGED_PRS_STEP, (row: Record<string, unknown>) => String(row.repo)], // each list is complete by itself
  // A held provider is not launched, so its newest hold is the one that counts.
  ["provider.refusal_hold", (row: Record<string, unknown>) => String(row.provider)],
  ["main.health.observed", () => ""],
  [REVIEW_PROVIDER_SEED_STEP, () => ""], // each row holds the highest value so far
  ["intervention.share", () => ""], // one row a day: the publisher asks for yesterday's and the board shows the newest
  ["routing.aa.result", () => ""], // W1-T12155: results quote the newest weekly floor for each measure.
  ["docs_garden.shadow", () => ""], // the docs garden asks only whether today has a row
  ["docs_garden.unreadable", () => ""],
  ["dep-review.decided", (row: Record<string, unknown>) => String(row.task_id)],
  ["dispatch.cost_of_delay.ready", () => ""],
  ["dispatch.cost_of_delay.fallback", () => ""],
  ["plan.move.stand_down", (row: Record<string, unknown>) => String(row.reason)],
  // W1-T9824: planFilingFileReadCost takes a repository's newest row that timed a read, so a pass that read nothing never replaces it.
  ["sweep.plan_filing_file_bound", (row: Record<string, unknown>) =>
    `${String(row.repository)} ${(row.read_timing as { reads?: unknown } | undefined)?.reads === 0 ? "idle" : "timed"}`],
  // W1-T20049: the refresh pacing takes the newest admission and the newest one that asked GitHub for a refresh, which its
  // entries' outcomes tell, so the newest row of each set of outcomes answers both.
  ["sweep.base_red.refresh_admission", (row: Record<string, unknown>) => outcomeSet(row.admitted)],
  ["queue_judge.scorecard", () => ""],
  ["queue_judge.packs_left_out", () => ""],
  ["host_resource.janitor_pass", (row: Record<string, unknown>) => String(row.host)],
  // Their readers take the archives, and no reader asks the live file for an older row.
  ["operator.intervention", () => ""],
  ["escalation.judged", () => ""],
  ["escalation.deduped", (row: Record<string, unknown>) => `${String(row.task_id)}:${String(row.issue_url)}`],
  // W1-T8621: a busy run writes several a minute, so a count of rows would drop the newest one of a run gone quiet.
  ["worker.state", (row: Record<string, unknown>) => String(row.run_id)],
]);

/** W1-T15942: a call that served no model (a swallowed sign-in failure logged as a "success") never trains the bound.
 *  It is marked by all three at once: OBSERVED usage of 0 input and 0 output tokens, and no served model. A reply whose
 *  usage was unavailable (counters default to 0), or that names its served model, or that carries real tokens with
 *  `served_model` null (adapters that report none), still counts. */
function servedNoModel(row: Record<string, unknown>): boolean {
  const tokens = row.tokens;
  if (typeof tokens !== "object" || tokens === null) return false;
  const { input, output } = tokens as Record<string, unknown>;
  const usageObserved = row.token_usage_state === undefined || row.token_usage_state === "observed";
  return input === 0 && output === 0 && usageObserved && row.served_model == null;
}

/** How many of a model's latest calls the bound is fit to. MEASURED on the fleet's review status timelines: from the
 *  merge of W1-T14038 (Dec 2 12:20 UTC) to Dec 5 14:00 UTC, 139 of 679 review runs (20%) were taken over as "owner
 *  proven dead", against 19 of 915 (2%) in the four days before, and those runs held 24% of review lane time. The
 *  remudero-ops withheld-verdict holds (#2668, #2702, #3032) name every withheld attempt in those chains
 *  reviewer-duration-tail. A fit to the whole live ledger is fixed at what a quiet host takes, so when a burst slows
 *  every review, the slow ones are stopped and rerun from the start, on the host that is already short of lanes.
 *  A fit to the latest calls judges a run against what reviews take now. MEASURED, the durations are right-skewed and
 *  their spread is a multiple, not a fixed number of ms: the log sd is 1.34 for sonnet and 0.40 for gpt-6.2-sol. A
 *  three-sigma rule on raw ms puts a heavy-tailed model's bound near its median and stops its healthy slow reviews, so
 *  the bound is fit to log durations, where that spread is symmetric. */
export const REVIEWER_TAIL_RECENT_CALLS = 50;

/** A reviewer call whose duration trains its model's bound (reviewer-duration-tail.ts), whatever its step name. */
export function isHealthyReviewerCall(row: Record<string, unknown>): boolean {
  const ms = row.worker_duration_ms;
  return row.subtype === "success" && (row.verdict === undefined || row.verdict === "success") && row.worker_exit !== "signal" &&
    !servedNoModel(row) && typeof ms === "number" && Number.isFinite(ms) && ms > 0;
}

/**
 * W1-T20050: which `review.reviewer` rows a rotation keeps by count. The medians take the newest rows of the step, `newest`
 * of them. The duration bound is fit to each model's latest {@link REVIEWER_TAIL_RECENT_CALLS} calls: that many healthy
 * ones always cover it, because a fit that also counts a stopped call counts fewer of them. The provider bound starts from
 * its own row. Without that row this answers undefined, and each model keeps its own newest rows, as since #21768.
 */
export function neededReviewerCalls<T extends CarriedRow>(rows: readonly T[], newest: number): ReadonlySet<T> | undefined {
  const seed = rows.find((row) => row.step === REVIEW_PROVIDER_SEED_STEP);
  if (typeof seed?.json?.value !== "number") return undefined;
  const calls = rows.filter((row) => row.step === "review.reviewer");
  const healthy = new Map<unknown, T[]>();
  for (const call of calls) {
    if (!call.json || !isHealthyReviewerCall(call.json)) continue;
    const model = healthy.get(call.json.routed_model) ?? [];
    model.push(call);
    healthy.set(call.json.routed_model, model);
  }
  return new Set([...calls.slice(-newest), ...[...healthy.values()].flatMap((model) => model.slice(-REVIEWER_TAIL_RECENT_CALLS))]);
}

/**
 * W1-T18004: steps whose rows no live-file reader asks for once their pull request has MERGED. Each reader of a step
 * here either looks a row up by an OPEN pull request (sweep.ts, fix.ts, review.ts, merge-probe.ts, pr-blocker.ts), or
 * reads the archive union, which keeps every row (the gardens, retro, analytics, the fix-learnings trial, the day's
 * spend). A step some live reader still counts over ended work is left out, and says so by its absence:
 * `sweep.base_reproduction` (main's known reds), `sweep.review_admitted` and `review.pending_posted` (measured waits),
 * `sweep.blocker_cleared` (each blocker's dwell), `fix.dispatch`, `fix.done`, `verdict` (a task's own history).
 * W1-T19725: nor may `ratify.approved` leave, by which a proposal is known to be filed, nor `fix.scope_amendment`, by
 * which a task's amendment is found again after its pull request merged.
 * A CLOSED pull request keeps its rows: it can be reopened on the same head. {@link CLOSED_PR_SPENT_STEPS} are the exception.
 */
export const MERGED_PR_SPENT_STEPS: ReadonlySet<string> = new Set([
  "pr.recovery.opened", "pr.recovery.evidence", "pr.recovery.acted", "pr.recovery.woke", "pr.recovery.terminal", "pr.recovery.operation",
  "refresh.clearance", "fix.progress_judged", "fix.progress_reused", "fix.learnings_shadow", "review.finding",
  "fix.remedy_path_execution", // W1-T10955: both of its readers take the archives too.
  "risk_judge.decision", "sweep.ratchet_judge.decided", "sweep.update_branch.skipped_not_open", "automerge.arm_skipped",
  "sweep.merge_probe", "review.provider_provenance", "pr.stuck", "pr.stuck.resolved", "sweep.fix.prepare_timing",
  // W1-T19725: each is asked for by an open pull request, its head or its url; the other readers take the archives too.
  "sweep.review_eligible", "review.replay_input", "review.stood_down", "sweep.fix_deferred_review_in_flight",
  "sweep.check_requeued", "sweep.check_requeue.deferred", "fix.flake_requeue_failed", "automerge.rearmed_after_disarm", "automerge.arm_failed",
  "automerge.clean_status_direct_merge", "pr.head_provider", "report.followups", "review.unwired_advisory", "review.post_failed",
  "security.codeql_summary_wording_captured",
  "security.codeql_summary_wording_escalated",
  "sweep.repeat_escalated",
  // W1-T20049: the first is read from the archives only, the others by one open pull request or its head, and by gardens from the archives.
  // `fix.commit_refused` and `fix.stood_down` stay: they end a TASK's round (sweep.ts's readFixRungEnd), whose `fix.dispatch` row stays too.
  "fix.self_check", "fix.learnings_outcome", "fix.pin_request", "sweep.fix.dispatch_failed",
  // W1-T20685: each live reader looks these up by an open pull request, its head or its url; the other readers take the archives.
  "automerge.direct_merge_updated", "sweep.update_branch.updated", "sweep.update_branch.attempted",
  "sweep.update_branch.pending_guard", "sweep.update_head_confirmed", "fix.live_round_resumed", "sweep.task_hold_comment",
  "sweep.contract_amended.refresh", "sweep.head_contract_refresh.attempted", "sweep.repeat_review_held",
  "sweep.repeat_review_hold_ended", "sweep.ci_gate_reaggregated", "sweep.base_red.stood_down",
]);

/** review.ts's re-review request, named here because review.ts reaches this module through ledger.ts. */
const REVIEW_REQUEUED_STEP = "sweep.review_requeued";

/** W1-T5318: one row per closed PR, merged or not, written by the sweep from GitHub's own closed state. */
export const PR_TERMINAL_STEP = "pr.terminal";

/**
 * W1-T11888: a finding's next action, always written with its `pr_url`, so only that url ends it. The fix prompt asks for an
 * open (or closed, then reopened) pull request's routes; the retro's ownership and harvest read the archives too.
 */
const FINDING_ROUTED_STEP = "review.finding_routed";

const CLEARED_BLOCKER_STEP = "sweep.blocker_cleared";

/** The terminal fact's measured episodes that have yet to be persisted as summaries. */
export function terminalBlockerHistory<Episode extends { pr: number; endMs?: number; endedBy?: string; endInferred?: boolean }>(
  cleared: Iterable<Episode>, pr: number, endMs: number,
): Array<Episode & { endMs: number }> {
  const pending: Array<Episode & { endMs: number }> = [];
  for (const episode of cleared) {
    if (episode.pr === pr && episode.endedBy === "terminal" && !episode.endInferred && episode.endMs === endMs) {
      pending.push({ ...episode, endMs });
    }
  }
  return pending;
}

/**
 * Give each blocker class's newest measured sample a place at the end of its step's quota.
 * The rest of the quota still goes to the newest rows. Rotation restores the retained rows to file order.
 */
function prioritizeBlockerHistory<T extends CarriedRow>(rows: T[]): T[] {
  const latest = new Map<string, T>();
  for (const row of rows) {
    const json = row.json;
    if (row.step === CLEARED_BLOCKER_STEP && typeof json?.blocker === "string" && json.end_inferred !== true &&
        typeof json.dwell_ms === "number" && Number.isFinite(json.dwell_ms) && json.dwell_ms >= 0) latest.set(json.blocker, row);
  }
  const preferred = new Set(latest.values());
  const history = rows.filter(row => row.step === CLEARED_BLOCKER_STEP);
  const prioritized = [...history.filter(row => !preferred.has(row)), ...history.filter(row => preferred.has(row))];
  let next = 0;
  return rows.map(row => row.step === CLEARED_BLOCKER_STEP ? prioritized[next++]! : row);
}

/**
 * This prune drops a PR's sweep rows only on a RECORDED terminal fact (ledger.ts's boundSweepRows bounds the
 * rest by age, W1-T5517): `verdict.merged` (sweep credit backfill), a run's `verdict` row reading `merged`, or
 * a `pr.terminal` row (merged or closed, W1-T5318). A closed PR whose fact is absent keeps its rows here.
 */
function recordedMergeKey(row: Record<string, unknown>, step: string | undefined): string | undefined {
  if (step === "verdict.merged" || step === PR_TERMINAL_STEP || (step === "verdict" && row.verdict === "merged")) return sweepPrKey(row);
  return undefined;
}

/**
 * An OWN-FILE REFRESH of a PR, as plan-pr-merge-safety.ts's `ownFilesRefreshCounts` counts it: the merge or arm
 * preflight's `automerge.direct_merge_updated` with `main_changed_own_files` and `own_files_cause` overlap, or the
 * sweep's `sweep.update_branch.updated` that names its own-file overlap.
 */
export function isOwnFileRefreshRow(row: Record<string, unknown>): boolean {
  if (row.step === "automerge.direct_merge_updated") return row.reason === "main_changed_own_files" && row.own_files_cause === "overlap";
  return row.step === "sweep.update_branch.updated" && (row.own_files_overlap === true || row.update_reason === "distance-overlap");
}

/**
 * W1-T17015 — OPEN-PR RECEIPTS: rows a reader counts or dedups over a PR's WHOLE open life. Rotation keeps every such
 * row of an open PR (no per-step newest-N cap, which is a hidden age bound: about two days of a busy step) and drops it
 * once the PR has a recorded merge, or when it precedes a closed `pr.terminal` (the facts that prune sweep.disposed).
 * To join, a step names its predicate here, beside its entry in ledger.ts's DECISION_RELEVANT_LEDGER_STEPS, and its
 * rows carry `pr_url` (a row without one keeps the step's cap). Each predicate names the reader it serves.
 */
export const OPEN_PR_RECEIPT_STEPS: ReadonlyMap<string, (row: Record<string, unknown>) => boolean> = new Map([
  // ownFilesRefreshCounts (OWN_FILES_REFRESH_BOUND) and own-files-hold.ts: a PR's own-file refreshes.
  ["automerge.direct_merge_updated", isOwnFileRefreshRow],
  ["sweep.update_branch.updated", isOwnFileRefreshRow],
]);

/** PRIMARY CONTROL: how long a row of {@link AGED_AFTER_MERGE_STEPS} stays once its pull request has merged. A refusal amendment looks three days back. */
const AGED_AFTER_MERGE_KEPT_MS = 3 * 24 * 60 * 60 * 1000;

/** W1-T20691: steps whose rows leave {@link AGED_AFTER_MERGE_KEPT_MS} after they were written, and only once their pull request has
 *  merged. Their live readers ask about an open pull request, one head, the newest lifetime or a task's last three days; the gardeners, trials and
 *  learners read the archives. The steps readFixRungEnd folds by task stay: a task's later pull request would read a gap
 *  in them as another end. */
export const AGED_AFTER_MERGE_STEPS: ReadonlySet<string> = new Set([
  "fix.base_refreshed", "fix.exhausted", "fix.needs_design", "fix.strike_refunded", "fix.superseded", "review.in_process_reclaimed", "review.post_refused", "review.semantic_incomplete",
  "review.skipped_closed_lifecycle", "shadow.review.semantic_incomplete", "sweep.base_fixed.refresh", "sweep.base_red.refresh",
  "sweep.fix.checkout_claim_declined",
]);

/** How the rows of a carried step leave the live log: their pull request merges, a newer row takes their place, a set time
 *  passes, or the step's newest-N cap drops the oldest. */
export type CarriedStepEnd = "merge" | "newer_row" | "age" | "count";

/** Steps that {@link pruneCarriedRows} ends at the merge by a rule of their own, beside {@link MERGED_PR_SPENT_STEPS}. */
const OWN_MERGE_RULE_STEPS: ReadonlySet<string> = new Set(["sweep.disposed", "review.posted", REVIEW_REQUEUED_STEP, "fix.ci_wait_handoff",
  FINDING_ROUTED_STEP, "sweep.fix.claim_yielded", "risk_judge.stop_checked"]);

/**
 * W1-T19726: steps whose rows only the newest-N cap ends, each with why no merge, newer row or age may end them. A new
 * carried step whose rows need the cap is named here: rows with no other end fill the file until something else must go.
 */
export const COUNT_ENDED_STEPS: ReadonlyMap<string, string> = new Map([
  ["daemon.sweep_light.held", "Instance holds span PR stages independently of merges or newer holds; the newest-N cap bounds live rows and the stage clock reads older evidence from archives."],
]);

/** PRIMARY CONTROL: how long a row of {@link AGE_ENDED_STEPS} stays. Its longest look back is the status board's day. */
const AGE_ENDED_KEPT_MS = 3 * 24 * 60 * 60 * 1000;

/** W1-T20688: steps whose rows leave {@link AGE_ENDED_KEPT_MS} after they were written, each with the live reader that looks no further
 *  back. The newest row of each step stays whatever its age. They name no pull request, so no merge ends them, and too few
 *  come in a day for the newest-N cap to hold them small. */
export const AGE_ENDED_STEPS: ReadonlyMap<string, string> = new Map([
  ["daemon.freshness_drain.completed", "restartCycleRow reads the drain of the restart that just ran; priorChildPlacements reads the newest row, and a wait measured since moves a kind again"],
  ["daemon.freshness_exit", "restartCycleRow, the crash check and the watchdog read the newest lifetime's end; the seven-day history reads the archives"],
  ["daemon.summary", "the crash check reads the newest lifetime's row and the board the newest one; its week of restarts comes from the archives"],
  ["daemon_selfrestart_for_freshness", "restartCycleRow reads the restart that just ran; the heartbeat reads the newest row"],
  ["daemon.handoff_yielded", "restartCycleRow reads the handoff of the restart that just ran"],
  ["daemon.standby_promoted", "restartCycleRow reads the handoff of the restart that just ran"],
  ["daemon.signal_exit", "the crash check and stoppedCycleRow read the newest lifetime's end, the latter from the archives too"],
  ["daemon.signal_drain.started", "stoppedCycleRow reads the newest lifetime's drain, from the archives too"],
  ["daemon.signal_drain.completed", "stoppedCycleRow reads the newest lifetime's drain, from the archives too"],
  ["lane.idle_summary", "the board sums one day, the dispatch-stall rule two hours, and a start reads the newest row"],
  ["inbox.draft_batch", "the heartbeat reads the newest row"],
  ["inbox.draft_batch.skipped", "the heartbeat reads the newest row"],
  ["inbox.draft_batch.deferred", "the heartbeat reads the newest row"],
  ["run_child.boot_settlement", "no code reads it back; a person reads the last starts"],
]);

/** When the rows of `step` leave the live log, or undefined when nothing says so. `endsByAge` is ledger.ts's own time bounds. */
export function carriedStepEnd(step: string, endsByAge: (step: string) => boolean): CarriedStepEnd | undefined {
  if (MERGED_PR_SPENT_STEPS.has(step) || AGED_AFTER_MERGE_STEPS.has(step) || OPEN_PR_RECEIPT_STEPS.has(step) || OWN_MERGE_RULE_STEPS.has(step)) return "merge";
  if (LATEST_ROW_LEDGER_STEPS.has(step)) return "newer_row";
  if (AGE_ENDED_STEPS.has(step) || endsByAge(step)) return "age";
  return COUNT_ENDED_STEPS.has(step) ? "count" : undefined;
}

/** W1-T20685: every step whose rows a merge ends, so that a merged pull request they name belongs on the sweep's list. Beside the
 *  spent steps: a checked stop, which stays {@link RISK_STOP_CHECKED_KEPT_MS}, and a round that yielded, which ledger.ts keeps by its
 *  surface. It voids a dispatch row of one head of an open pull request; adaptive-wip.ts reads the archives. */
const MERGE_ENDED_STEPS: ReadonlySet<string> = new Set([...MERGED_PR_SPENT_STEPS, ...AGED_AFTER_MERGE_STEPS, "sweep.fix.claim_yielded", "risk_judge.stop_checked"]);

export const stepEndsAtMerge = (step: string): boolean => MERGE_ENDED_STEPS.has(step);

/** A row {@link OPEN_PR_RECEIPT_STEPS} keeps for its PR's open life. */
export function isOpenPrReceiptRow(row: Record<string, unknown>): boolean {
  const matches = typeof row.step === "string" ? OPEN_PR_RECEIPT_STEPS.get(row.step) : undefined;
  return matches !== undefined && prUrlKey(row.pr_url) !== undefined && matches(row);
}

/** What risk-judgment-gate.ts reads to decide whether an open PR's head may merge: a PR's hand-off, each ruling, each stop
 *  and a person's release. */
const RISK_GATE_STEPS: ReadonlySet<string> = new Set([
  "risk_judge.decision", "risk_judge.escalated", "automerge.risk_override_observed", "automerge.capped_override_granted",
]);

/** W1-T19157 — why a head is due a judgment when no run handed it off: a person, a session or Dependabot opened it. */
export const OPENED_OUTSIDE_A_RUN = "opened_outside_a_run";

/** W1-T19157 — in `record` mode a ruling is kept under a step of its own, which no merge gate reads. */
export const RISK_RECORDED_STEP = "risk_judge.recorded";

/** W1-T19157 — one row per stopped pull request that no run handed off and that has merged: did it merge as the judge
 *  stopped it (`unchanged`), or at another head (`changed`)? The share of unchanged merges is the judge's false-alarm rate. */
export const RISK_STOP_OUTCOME_STEP = "risk_judge.stop_outcome";

/** Is this row a stop, or a stop kept for the record, of a pull request no run handed off? */
export function isOutsideRunStop(row: Readonly<Record<string, unknown>>): boolean {
  return (row.step === "risk_judge.decision" || row.step === RISK_RECORDED_STEP) && row.action === "escalate" &&
    row.availability !== "unavailable" && row.handoff === OPENED_OUTSIDE_A_RUN;
}

/** W1-T19073 — one row per stop on a merged pull request that was checked against main. Its `label` settles the stop. */
export const RISK_STOP_CHECKED_STEP = "risk_judge.stop_checked";

/** W1-T19179 — a task whose stopped build two judges found at fault: its pull request closed for a rebuild, or, after the last
 *  rebuild, its record to be withdrawn. The machine-filing judge withdraws it; the daily summary names both. */
export const RISK_STOP_REBUILT_STEP = "risk_stop.rebuilt";
export const RISK_STOP_DROP_STEP = "risk_stop.drop_asked";
/** W1-T19179 — a stop that has held its pull request for two hours: a fault of the flow, named in the daily summary. */
export const RISK_STOP_OVERDUE_STEP = "risk_stop.overdue";

/** What the risk judge objected to, for a row that stops a pull request; undefined for any other row. */
export function riskStopFindings(row: Readonly<Record<string, unknown>>): string[] | undefined {
  if ((row.step !== "risk_judge.decision" && row.step !== RISK_RECORDED_STEP) || row.action !== "escalate" || row.availability === "unavailable") return undefined;
  const reasons = (Array.isArray(row.reasons) ? row.reasons : []).filter((f): f is string => typeof f === "string" && f.trim() !== "");
  if (reasons.length > 0) return reasons;
  return typeof row.reason === "string" && row.reason.trim() !== "" ? [row.reason] : undefined;
}

/** How long after its merge a pull request may still get its ruling for the record (sweep.ts's `recordMergedRulings`). */
export const RISK_RECORD_WINDOW_MS = 24 * 60 * 60 * 1000;

/** W1-T20685 — how long a checked stop outlives its merge. {@link RISK_RECORD_WINDOW_MS} after a merge no stop is checked again
 *  (sweep.ts's `mergedRiskStops`), and the daily summary counts one day. Every other reader takes the archives.
 *  BACKSTOP: twice that window. */
export const RISK_STOP_CHECKED_KEPT_MS = 2 * RISK_RECORD_WINDOW_MS;

/**
 * W1-T19157 — which of `rows` the count of stopped pull requests still needs, as a test over one row: a stop until its pull
 * request has its outcome row or is closed unmerged, and a ruling for the record while its merge is recent enough to be
 * ruled on again. Under the newest-N cap alone, a pull request that stays open past 200 later rulings gets no outcome.
 */
export function riskOutcomeRowTest(rows: Iterable<CarriedRow>, nowMs: number): (row: Record<string, unknown>) => boolean {
  const settled = new Set<unknown>();
  for (const { json } of rows) {
    if (json?.step === RISK_STOP_OUTCOME_STEP) settled.add(json.pull_request);
    if (json?.step === PR_TERMINAL_STEP && json.state === "closed") settled.add(prUrlKey(json.pr_url));
  }
  return (row) => {
    if (row.step === RISK_RECORDED_STEP && Date.parse(String(row.ts)) >= nowMs - RISK_RECORD_WINDOW_MS) return true;
    const key = isOutsideRunStop(row) ? prUrlKey(row.pr_url) : undefined;
    return key !== undefined && !settled.has(key);
  };
}

/**
 * W1-T19072 — which of `rows` the merge gate still needs, as a test over one row. Such a row is under no newest-N cap: with
 * its stop or its hand-off gone, a PR reads as one the risk judge never covered, and merges. A PR counts as open while the
 * sweep's own `sweep.disposed` rows of it are carried, which leave at its merge or close. A row of any other PR keeps its
 * step's cap, so nothing here is kept for good and a finished run's `handed_off` verdict stays in its history as before.
 */
export function riskGateRowTest(rows: Iterable<CarriedRow>): (row: Record<string, unknown>) => boolean {
  const open = new Set<unknown>();
  for (const { json } of rows) {
    // A reversibly closed PR's `keep_head_branch` row is carried at any age, so it is no sign of an open PR.
    if (json?.step === "sweep.disposed" && typeof json.keep_head_branch !== "string") open.add(json.pr_number);
  }
  return (row) => {
    const gated = RISK_GATE_STEPS.has(String(row.step)) || (row.step === "verdict" && row.verdict === "handed_off");
    if (!gated) return false;
    const key = prUrlKey(row.pr_url);
    return open.has(key === undefined ? row.pr_number : Number(key.slice(key.lastIndexOf("#") + 1)));
  };
}

/** A ledger row that records a PR MERGE: `verdict.merged`, a `verdict` row reading `merged`, or a sweep
 *  `pr.terminal` row reading `merged` — most merges are ledgered only as the last. */
export function isMergedLedgerRow(row: Record<string, unknown>): boolean {
  return row.step === "verdict.merged" || (row.step === "verdict" && row.verdict === "merged")
    || (row.step === PR_TERMINAL_STEP && row.state === "merged");
}

/**
 * A merged PR's rows that a live-file reader still asks for. `dueRepairFilings` counts acted
 * repair-surface rows of ANY PR inside its window (stale also dedups a re-close), and
 * `keepReversiblyClosedHeads` reads `keep_head_branch` off acted closes. Every other reader keys on
 * an open PR.
 */
const MERGED_KEPT_DISPOSITIONS: ReadonlySet<unknown> = new Set(["blocked-fixable", "blocked-ambiguous", "stale", "conflicted"]);

function keptAfterMerge(row: Record<string, unknown>): boolean {
  if (row.acted !== true) return false;
  return MERGED_KEPT_DISPOSITIONS.has(row.disposition) || typeof row.keep_head_branch === "string";
}

function sweepPrKey(row: Record<string, unknown>): string | undefined {
  return prUrlKey(row.pr_url);
}

/** `owner/repo#n` for a GitHub PR url, the identity every PR-keyed carry and terminal-row read shares. */
export function prUrlKey(prUrl: unknown): string | undefined {
  const match = typeof prUrl === "string" ? /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(prUrl) : null;
  return match ? `${match[1]}#${match[2]}` : undefined;
}

export function recordedOpenPrTest(rows: readonly CarriedRow[]): (row: Record<string, unknown>) => boolean {
  const latest = new Map<string, unknown[]>();
  for (const { step, json } of rows) {
    if (step === SWEEP_OPEN_PRS_STEP && typeof json?.repo === "string" && Array.isArray(json.open_prs)) {
      latest.set(json.repo, json.open_prs);
    }
  }
  const keys = new Set<string>();
  const numbers = new Set<number>();
  for (const [repo, openPrs] of latest) {
    for (const key of openPrs) {
      if (typeof key !== "string" || !key.startsWith(`${repo}#`)) continue;
      keys.add(key);
      numbers.add(Number(key.slice(repo.length + 1)));
    }
  }
  if (keys.size === 0) return () => false;
  return (row) => {
    const key = prUrlKey(row.pr_url);
    return key === undefined ? typeof row.pr_number === "number" && numbers.has(row.pr_number) : keys.has(key);
  };
}

/**
 * The compact stand-in for a merged PR's plan-only `review.posted` row (E6b, 2026-10-03). Measured on the
 * fleet host's live file: review.posted was 947 KB of the 4.14 MB carried core, 89 of its 200 rows belonged
 * to PRs with a recorded merge, and 71 rows were plan-only reviews averaging 4.9 KB. The one live-file
 * reader that needs a MERGED PR's review is status.ts's plan-only credit refusal, and it reads only
 * `pr_url`, `head_sha` and `plan_only`; every other live reader keys on an open PR, and the history
 * readers (retro, calibration, analytics, field trials) read the archive union.
 */
export const PLAN_ONLY_REVIEW_MARKER_STEP = "review.plan_only_reviewed";

/** W1-T17990: the head a CI-wait row is about, by the four fields sweep.ts `pendingFixCiHandoff` matches a row on. */
function ciWaitHeadKey(row: Record<string, unknown>): string {
  return JSON.stringify([row.task_id, row.pr_number, row.pr_url, row.head_sha]);
}

/**
 * W1-T17990: the `fix.ci_wait_handoff` rows `pendingFixCiHandoff` can still return. It takes a head's newest handoff,
 * takes none once a `fix.live_round_resumed` row for that head names the CI wait, and is asked only about an open PR. A
 * CLOSED PR keeps its row, because it can be reopened on the same head.
 */
function liveCiWaitHandoffs<T extends CarriedRow>(rows: readonly T[], merged: ReadonlySet<string>): ReadonlySet<T> {
  const newest = new Map<string, T>();
  const resumed = new Set<string>();
  for (const row of rows) {
    if (!row.json) continue;
    if (row.step === "fix.ci_wait_handoff") newest.set(ciWaitHeadKey(row.json), row);
    else if (row.step === "fix.live_round_resumed" && row.json.ci_wait_handoff === true) resumed.add(ciWaitHeadKey(row.json));
  }
  return new Set([...newest].filter(([key, row]) => {
    const pr = prUrlKey(row.json?.pr_url);
    return !resumed.has(key) && !(pr !== undefined && merged.has(pr));
  }).map(([, row]) => row));
}

/**
 * W1-T18004: which pull request is this row about? By its url; a row that carries only a number is matched when the
 * rows name exactly one pull request with that number, so a number two repositories share decides nothing.
 */
function rowPrKeyOf(rows: readonly CarriedRow[]): (row: Record<string, unknown>) => string | undefined {
  const byNumber = new Map<number, Set<string>>();
  for (const { json } of rows) {
    const named = json === undefined ? undefined : prUrlKey(json.pr_url);
    for (const key of named === undefined ? mergedPrListKeys(json ?? {}) : [named]) {
      const number = Number(key.slice(key.lastIndexOf("#") + 1));
      byNumber.set(number, (byNumber.get(number) ?? new Set()).add(key));
    }
  }
  return (row) => {
    if (row.pr_url !== undefined) return prUrlKey(row.pr_url);
    const named = typeof row.pr_number === "number" ? byNumber.get(row.pr_number) : undefined;
    return named?.size === 1 ? [...named][0] : undefined;
  };
}

/**
 * W1-T20452: how long a pull request that is no longer open keeps its {@link CLOSED_PR_SPENT_STEPS} rows, from the last row
 * that names it. Of 104 closed without a merge in the 11 days to 2026-12-31, three were reopened: after 9 minutes, 28 minutes
 * and 7 h 46 min. BACKSTOP: a later reopening finds its rows in the archives only, and each reader asks its question again.
 */
export const CLOSED_PR_ROWS_KEPT_MS = 24 * 3_600_000;

/**
 * W1-T20452: the {@link MERGED_PR_SPENT_STEPS} that also leave a day after a pull request closed, merged or not. No merge,
 * review or repair limit reads them from the live log: the `fix.*` readers take the archives, the next two are keyed by
 * main's commit and asked again, `sweep.review_eligible` is a place in the review queue, and a stuck pull request is
 * reported again after a day. Every other step stays, because a reopened pull request without it would read as new.
 */
export const CLOSED_PR_SPENT_STEPS: ReadonlySet<string> = new Set([
  "fix.learnings_shadow", "fix.learnings_outcome", "fix.self_check", "fix.remedy_path_execution",
  "refresh.clearance", "sweep.merge_probe", "sweep.review_eligible", "pr.stuck", "pr.stuck.resolved",
]);

/**
 * Is this row about a pull request that closed over {@link CLOSED_PR_ROWS_KEPT_MS} ago? Its own end row (`pr.terminal`)
 * leaves by its step's count within a day, so the sweep's newest list of open ones decides: the list is `whole`, the pull
 * request is not on it, and the newest row that names the pull request is that much older than the list. A list that may
 * be cut off at GitHub's page limit is not `whole`, and a failed read writes none; both let nothing go.
 */
function longClosedPrTest(rows: readonly CarriedRow[], keyOf: (row: Record<string, unknown>) => string | undefined): (row: Record<string, unknown>) => boolean {
  const lists = new Map<string, { open: ReadonlySet<unknown>; whole: boolean; atMs: number }>();
  const lastNamedMs = new Map<string, number>();
  for (const { step, json } of rows) {
    if (json === undefined) continue;
    if (step === SWEEP_OPEN_PRS_STEP && typeof json.repo === "string" && Array.isArray(json.open_prs)) {
      lists.set(json.repo, { open: new Set(json.open_prs), whole: json.whole === true, atMs: Date.parse(String(json.ts)) });
    }
    const key = keyOf(json);
    // A row with no readable time could be new: NaN stays, and its pull request keeps every row.
    if (key !== undefined) lastNamedMs.set(key, Math.max(lastNamedMs.get(key) ?? -Infinity, Date.parse(String(json.ts))));
  }
  return (row) => {
    const key = keyOf(row);
    const list = key === undefined ? undefined : lists.get(key.slice(0, key.lastIndexOf("#")));
    return list?.whole === true && !list.open.has(key) && list.atMs - lastNamedMs.get(key!)! > CLOSED_PR_ROWS_KEPT_MS;
  };
}

/** W1-T20684: the pull requests a {@link SWEEP_MERGED_PRS_STEP} row says have merged, as {@link prUrlKey} names them. */
export function mergedPrListKeys(row: Readonly<Record<string, unknown>>): string[] {
  if (row.step !== SWEEP_MERGED_PRS_STEP || typeof row.repo !== "string" || !Array.isArray(row.merged)) return [];
  return row.merged.filter((n) => Number.isSafeInteger(n)).map((n) => `${String(row.repo)}#${String(n)}`);
}

/** Rows the next live file need not carry: merged PRs' sweep and review rows, and superseded latest-only rows. */
export function pruneCarriedRows<T extends CarriedRow>(rows: readonly T[], nowMs = systemClock.now()): T[] {
  const merged = new Set<string>();
  // W1-T5759: a CLOSED terminal row covers only the PR's rows that precede it in file order, because a closed
  // PR can be reopened and the rows the sweep writes while it is open again are live. A merge cannot be undone.
  const closedAt = new Map<string, number>();
  const latestByKey = new Map<string, T>();
  for (const [index, row] of rows.entries()) {
    if (!row.json) continue;
    for (const key of mergedPrListKeys(row.json)) merged.add(key);
    const mergeKey = recordedMergeKey(row.json, row.step);
    if (mergeKey && row.step === PR_TERMINAL_STEP && row.json.state !== "merged") closedAt.set(mergeKey, index);
    else if (mergeKey) merged.add(mergeKey);
    const keyOf = row.step === undefined ? undefined : LATEST_ROW_LEDGER_STEPS.get(row.step);
    // File order, not ts order: the readers take the LAST row in the file.
    if (keyOf) latestByKey.set(`${row.step}\u0000${keyOf(row.json)}`, row);
    else if (row.step !== undefined && AGE_ENDED_STEPS.has(row.step)) latestByKey.set(row.step, row);
  }
  const ciWaits = liveCiWaitHandoffs(rows, merged);
  const prKeyOf = rowPrKeyOf(rows);
  const longClosed = longClosedPrTest(rows, prKeyOf);
  const carried = rows.filter((row, index) => {
    if (!row.json || row.step === undefined) return true;
    if (row.step === "fix.ci_wait_handoff") return ciWaits.has(row);
    if (row.step === FINDING_ROUTED_STEP) return !merged.has(prUrlKey(row.json.pr_url) ?? "");
    const keyOf = LATEST_ROW_LEDGER_STEPS.get(row.step);
    if (keyOf) return latestByKey.get(`${row.step}\u0000${keyOf(row.json)}`) === row;
    if (AGE_ENDED_STEPS.has(row.step)) {
      return latestByKey.get(row.step) === row || !(nowMs - Date.parse(String(row.json.ts)) > AGE_ENDED_KEPT_MS);
    }
    if (row.step === RISK_STOP_CHECKED_STEP) {
      const ended = row.json.decided_by === "main_check" || merged.has(prKeyOf(row.json) ?? ""); // main is asked about a merge only
      return !(ended && nowMs - Date.parse(String(row.json.ts)) > RISK_STOP_CHECKED_KEPT_MS);
    }
    if (AGED_AFTER_MERGE_STEPS.has(row.step)) {
      return !(merged.has(prKeyOf(row.json) ?? "") && nowMs - Date.parse(String(row.json.ts)) > AGED_AFTER_MERGE_KEPT_MS);
    }
    const receipt = isOpenPrReceiptRow(row.json);
    if (stepEndsAtMerge(row.step) && !receipt) {
      return !merged.has(prKeyOf(row.json) ?? "") && !(CLOSED_PR_SPENT_STEPS.has(row.step) && longClosed(row.json));
    }
    // W1-T17990: a `sweep.review_requeued` row releases one head's verdict, so it leaves with its PR's `review.posted` rows.
    if (row.step !== "sweep.disposed" && row.step !== "review.posted" && row.step !== REVIEW_REQUEUED_STEP && !receipt) return true;
    const key = sweepPrKey(row.json);
    if (receipt) return key === undefined || !(merged.has(key) || index < (closedAt.get(key) ?? -1));
    if (key === undefined || !(merged.has(key) || index < (closedAt.get(key) ?? -1))) return true;
    return row.step === "sweep.disposed" && keptAfterMerge(row.json);
  });
  return prioritizeBlockerHistory(carried);
}

/** One marker per (PR, head) whose plan-only review is in `rows` but not `carried`, unless a carried marker has it. */
export function planOnlyReviewMarkers<T extends CarriedRow>(rows: readonly T[], carried: readonly T[]): Array<Record<string, unknown>> {
  const kept = new Set(carried);
  const seen = new Set<string>();
  for (const row of carried) {
    if (row.step === PLAN_ONLY_REVIEW_MARKER_STEP && row.json) seen.add(`${String(row.json.pr_url)}\u0000${String(row.json.head_sha)}`);
  }
  const markers: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const json = row.json;
    if (kept.has(row) || row.step !== "review.posted" || json?.plan_only !== true) continue;
    if (typeof json.pr_url !== "string" || typeof json.head_sha !== "string") continue;
    const key = `${json.pr_url}\u0000${json.head_sha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    markers.push({ pr_url: json.pr_url, head_sha: json.head_sha, plan_only: true, review_task_id: json.task_id, reviewed_at: json.ts });
  }
  return markers;
}

/** W1-T17010 — the merge preflight's refresh row; a lap runs from it to the row that settles it. */
export const OWN_FILE_REFRESH_STEP = "automerge.direct_merge_updated";
type LapRow = Record<string, unknown>;
/** Blockers a refreshed head reports while it is still on its way to merge; any other blocker ends its hold. */
const PROGRESS_BLOCKERS: ReadonlySet<string> = new Set(["awaiting-ci", "awaiting-review", "awaiting-arm", "armed-idle"]);
const SETTLING_STEPS: ReadonlySet<string> = new Set([
  PR_TERMINAL_STEP, "automerge.armed", "automerge.clean_status_direct_merge", OWN_FILE_REFRESH_STEP,
]);

const prNumberOf = (url: string): number | undefined => {
  const n = Number(url.split("/").pop());
  return Number.isSafeInteger(n) ? n : undefined;
};

/** Does this row end the lap of a refresh that left `priorHeadSha`? */
function endsRefreshLap(row: LapRow, priorHeadSha: unknown): boolean {
  if (SETTLING_STEPS.has(String(row.step)) || isMergedLedgerRow(row)) return true; // any merge the prune counts
  return row.step === "sweep.disposed" && row.head_sha !== priorHeadSha && typeof row.blocker === "string" &&
    !PROGRESS_BLOCKERS.has(row.blocker);
}

/**
 * The row rotation writes for a settled lap whose refresh or settling row it drops (a merged PR's refresh rows
 * leave the live file, W1-T17015), so the measured sample the expiry reads survives rotation. Rotation's
 * per-step cap keeps the newest of them, as it does every decision-relevant step.
 */
export const OWN_FILES_LAP_STEP = "automerge.refresh_lap_settled";

/** A lap row names its PR as `lap_pr_url`, so no PR-keyed reader or prune takes a rotation row for PR activity. */
export function settledLapRow(lap: SettledRefreshLap): Record<string, unknown> {
  return { lap_pr_url: lap.pr_url, refreshed_at: lap.refreshed_at, lap_ms: lap.lap_ms };
}

export interface SettledRefreshLap {
  pr_url: string;
  refreshed_at: string;
  lap_ms: number;
}

const lapKey = (lap: SettledRefreshLap): string => `${lap.pr_url}\u0000${lap.refreshed_at}`;

/**
 * W1-T17010: settled laps derived from the raw refresh rows the rows hold, any reason. A lap ends at the first later
 * row about its PR that ends it (own-files-hold.ts). One walk, because rotation runs this on the daemon's main loop: a
 * scan from each refresh to its end read the rest of the file again for every refresh still waiting. A PR has at most
 * one refresh waiting, since its next one ends the lap before it.
 */
function rawSettledLaps(rows: readonly LapRow[]): SettledRefreshLap[] {
  const openedLaps: Array<{ url: string; at: string; priorHeadSha: unknown; end?: string }> = [];
  const waiting = new Map<string, (typeof openedLaps)[number]>();
  // A row that carries only a number is about every waiting PR with that number, whichever repository it is in.
  const urlsByNumber = new Map<number, Set<string>>();
  for (const row of rows) {
    if (typeof row.ts !== "string") continue;
    const urls = typeof row.pr_url === "string" ? [row.pr_url]
      : row.pr_url === undefined && typeof row.pr_number === "number" ? urlsByNumber.get(row.pr_number) ?? [] : [];
    for (const url of urls) {
      const openLap = waiting.get(url);
      if (openLap === undefined || !endsRefreshLap(row, openLap.priorHeadSha)) continue;
      openLap.end = row.ts;
      waiting.delete(url);
    }
    if (row.step !== OWN_FILE_REFRESH_STEP || typeof row.pr_url !== "string") continue;
    const openLap = { url: row.pr_url, at: row.ts, priorHeadSha: row.prior_head_sha };
    openedLaps.push(openLap);
    waiting.set(openLap.url, openLap);
    const number = prNumberOf(openLap.url);
    if (number !== undefined) urlsByNumber.set(number, (urlsByNumber.get(number) ?? new Set()).add(openLap.url));
  }
  return openedLaps.flatMap(({ url, at, end }) => {
    const ms = end === undefined ? NaN : Date.parse(end) - Date.parse(at);
    return Number.isFinite(ms) && ms >= 0 ? [{ pr_url: url, refreshed_at: at, lap_ms: ms }] : [];
  });
}

/** Every settled lap the rows hold: derived from raw refresh rows, or carried by a rotation's lap row. One per refresh. */
export function settledRefreshLaps(rows: readonly LapRow[]): SettledRefreshLap[] {
  const byKey = new Map<string, SettledRefreshLap>();
  for (const row of rows) {
    if (row.step !== OWN_FILES_LAP_STEP || typeof row.lap_pr_url !== "string" || typeof row.refreshed_at !== "string" ||
      typeof row.lap_ms !== "number" || !Number.isFinite(row.lap_ms) || row.lap_ms < 0) continue;
    const lap = { pr_url: row.lap_pr_url, refreshed_at: row.refreshed_at, lap_ms: row.lap_ms };
    byKey.set(lapKey(lap), lap);
  }
  for (const lap of rawSettledLaps(rows)) byKey.set(lapKey(lap), lap);
  return [...byKey.values()];
}


/**
 * The laps a rotation must write as {@link OWN_FILES_LAP_STEP} rows: each lap the raw rows `before` it settle
 * and the rows it keeps no longer hold. A lap only a carried lap row held is never written again, so the
 * step's cap ages those out.
 */
export function droppedSettledLaps(before: readonly LapRow[], kept: readonly LapRow[]): SettledRefreshLap[] {
  const still = new Set(settledRefreshLaps(kept).map(lapKey));
  return rawSettledLaps(before).filter((lap) => !still.has(lapKey(lap)));
}
