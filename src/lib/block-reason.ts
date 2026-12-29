/**
 * Block-REASONING (W1-T46) — the daemon's successor to `rmd drain`/daemon v1's
 * blunt STOP-ON-BLOCK (drain.ts / daemon.ts's `runDaemon`). v1 halts the WHOLE
 * loop on ANY non-merged verdict because it cannot tell a transient blip from
 * a real blocker, or a self-contained failure from one real downstream work
 * needs. This module is the pure, DETERMINISTIC decision daemon.ts wires in:
 * given a block's verdict and the plan's DAG, what happens next?
 *
 *   TRANSIENT (`blocked_transient` — run-task.ts's own worker-level retry
 *   loop already ran the raw evidence through W1-T7's `classifyFailure`
 *   before giving up and returning this verdict, so this module never
 *   re-derives the classification, only reuses W1-T7's `RetryState`/
 *   `planRetry` machinery to BOUND how many times the daemon retries the
 *   whole task) -> retry, no strike, bounded by MAX_TRANSIENT_RETRIES.
 *
 *   A freshness `handed_off` verdict carries an open PR and waits for its review, the same
 *   disposition as `awaiting_merge`; neither is a failure or a retry attempt.
 *
 *   Anything else is a real failure (a "strike"). The plan's DAG then decides
 *   between the remaining two buckets, via `transitiveDependents` (plan.ts) —
 *   never a criticality/importance heuristic invented here:
 *
 *   INDEPENDENT-FAILURE (zero transitive dependents — nothing in the plan
 *   needs this task) -> skip ONLY this task, continue everything else, flag
 *   it (the caller both logs it and flips the task's in-memory `status` to
 *   `blocked` so `nextRunnable` never reconsiders it this run).
 *
 *   GENUINE BLOCKER (one or more transitive dependents — real downstream work
 *   needs this task merged) -> halt and escalate for a human. This is the ONE invariant that
 *   never bends: a task with a real dependent NEVER gets silently skipped
 *   ("never continue into the gap", MASTER-PLAN §4).
 *
 * DECISION RECORD (W1-T46 PR): the independent/genuine split is a strict
 * "does anything transitively depend on it at all" binary — deliberately NOT
 * a criticality/importance weighing (e.g. is the task on the `--until`
 * critical path). The plan schema carries no such signal, and inventing one
 * risks silently skipping a real downstream need — this codebase's consistent
 * fail-closed bias (see classify.ts: "maybe transient is never good enough").
 */

import { INITIAL_RETRY_STATE, planRetry, type FailureClass, type RetryState } from "./classify.js";
import { transitiveDependents, type Plan } from "./plan.js";
import type { RunResult } from "./run-result.js";

export { INITIAL_RETRY_STATE, type RetryState };

// ── W1-T14671: a build that cannot fetch the data its task names stops and asks for it ───────────
/** The run verdict of that stop. Never transient, never fixable: no rung here can reach the data. */
export const EXTERNAL_DATA_VERDICT = "blocked_external_data";
export const EXTERNAL_DATA_REASON = "external-data-unreachable";
/** The anchored report line a worker ends on; `prompt-render.ts` tells every implement worker about it. */
export const EXTERNAL_DATA_REPORT_KEY = "EXTERNAL_DATA_UNREACHABLE";

const FETCH_WORD = /\b(?:fetch(?:es|ed|ing)?|download(?:s|ed|ing)?)\b/i;
const FETCHED_DATA = [
  /\bpinned (?:data )?snapshot\b/i,
  /\bAPI extract\b/i,
  /\b(?:fetch(?:es|ed|ing)?|download(?:s|ed|ing)?)\b.{0,120}?\b(?:data|data ?sets?|snapshots?|extracts?|corpus|dumps?)\b/i,
  /\b(?:data|data ?sets?|snapshots?|extracts?|corpus|dumps?)\b.{0,120}?\b(?:fetched|downloaded)\b/i,
];

/** True when this task sentence names external data the build must fetch. */
export function namesFetchedData(sentence: string): boolean {
  return FETCHED_DATA.some((pattern) => pattern.test(sentence));
}

/** The wider test. The prompt and review share it, so every task review can hold to the rule was told it. */
export function speaksOfFetching(text: string): boolean {
  const flat = text.replace(/\s+/g, " ");
  return FETCH_WORD.test(flat) || namesFetchedData(flat);
}

/** A worker that needs no data sometimes fills the line in all the same: "not applicable (no external data needed)". */
const NO_FETCH_NEEDED = /^(?:not applicable|not needed|no external data|none|n\/a|nothing)(?=$|[\s.,:;(])/i;

/** The fetch command a worker's report names, or undefined. Neither the contract's own `<...>` placeholder nor an
 *  answer that says no data is needed is a command. */
export function parseExternalDataUnreachable(report: string): { fetchCommand: string } | undefined {
  const last = [...report.matchAll(new RegExp(`^[ \\t]*${EXTERNAL_DATA_REPORT_KEY}:[ \\t]*(.*)$`, "gm"))].at(-1);
  const fetchCommand = (last?.[1] ?? "").trim().replace(/^`(.*)`$/, "$1").trim();
  return fetchCommand && !fetchCommand.startsWith("<") && !NO_FETCH_NEEDED.test(fetchCommand) ? { fetchCommand } : undefined;
}

/** The blocked run's result. `RunResult`'s union does not list this verdict yet, so the one widening cast is here. */
export function externalDataRunResult(run: Omit<RunResult, "verdict">): RunResult {
  return { ...run, verdict: EXTERNAL_DATA_VERDICT as string as RunResult["verdict"] };
}

/** What a person is asked to do: run the named command on a host that has network. No `Escalation` annotation:
 *  importing escalate.ts, even for its type, closes an import cycle through review.ts; the caller type-checks it. */
export function externalDataEscalation(
  blocked: { taskId: string; runId: string; branch: string; fetchCommand: string },
) {
  return {
    class: "MANUAL" as const,
    taskId: blocked.taskId,
    runId: blocked.runId,
    summary: `${blocked.taskId} cannot fetch its data (${EXTERNAL_DATA_REASON})`,
    detail:
      `The build could not fetch the external data its task names, so it stopped and committed no data in its place.\n\n` +
      `Run this on a host that has network:\n\n    ${blocked.fetchCommand}\n\nBranch kept: ${blocked.branch}`,
    options: [
      { label: "fetch-and-redispatch", detail: `run \`${blocked.fetchCommand}\` on a host with network, supply the data, then re-dispatch` },
      { label: "allow-a-stand-in", detail: "amend the task design to say a labelled stand-in is acceptable, then re-dispatch" },
    ],
    recommendation: "fetch-and-redispatch",
    consequence: "the task stays blocked until its data is supplied or its design allows a labelled stand-in",
  };
}

/**
 * The verdict -> W1-T7 {@link FailureClass} mapping. `blocked_transient` is
 * the ONLY verdict run-task.ts's worker-level retry loop ever produces for a
 * transient cause (its `isTransientWorkerError` already gates on
 * `classifyFailure`) — every other non-merged verdict is a real, deterministic
 * failure (a strike), fail-closed exactly as W1-T7's own classifier is.
 *
 * `task_already_merged` is a completed task, not a retryable failure. The dispatcher's
 * projection observed merge credit after selection; its own older snapshot can lag behind.
 */
export function verdictFailureClass(verdict: RunResult["verdict"]): FailureClass | "done" {
  if (verdict === "task_already_merged") return "done";
  return verdict === "blocked_transient" ? "transient" : "strike";
}

export type BlockDisposition =
  | { kind: "awaiting_merge" }
  | { kind: "already_merged" }
  | { kind: "retry_transient"; state: RetryState }
  | { kind: "independent_failure"; dependents: string[] }
  | { kind: "genuine_blocker"; dependents: string[] };

/**
 * Reason about one block. `state` is the CALLER's per-task {@link RetryState},
 * threaded across daemon ticks for the SAME task id (a fresh
 * {@link INITIAL_RETRY_STATE} the first time a task blocks; the caller drops
 * it once the disposition is no longer `retry_transient`). Pure — no I/O, no
 * mutation of `plan` — the caller applies the disposition (retry / flag+skip
 * / halt+escalate).
 */
export function reasonAboutBlock(
  plan: Plan,
  taskId: string,
  verdict: RunResult["verdict"],
  state: RetryState = INITIAL_RETRY_STATE,
): BlockDisposition {
  if (verdict === "awaiting_merge" || verdict === "handed_off") return { kind: "awaiting_merge" };
  const cls = verdictFailureClass(verdict);
  if (cls === "done") return { kind: "already_merged" };
  if (cls === "transient") {
    const action = planRetry(state, "transient");
    if (action.kind === "retry_transient") return { kind: "retry_transient", state: action.state };
    // MAX_TRANSIENT_RETRIES exhausted ("give_up") — no longer safe to assume
    // transience; fall through to the SAME DAG-based classification below as
    // any other real failure.
  }
  const dependents = [...transitiveDependents(plan, taskId)].sort();
  if (dependents.length === 0) return { kind: "independent_failure", dependents };

  return { kind: "genuine_blocker", dependents };
}
