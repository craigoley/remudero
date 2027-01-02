// src/lib/refusal-amendment.ts — W1-T4838: A WORKER'S REASONED REFUSAL BECOMES A PLAN AMENDMENT.
//
// A worker's categorized refusal used to be re-dispatched as a `no_pr` failure until the breaker
// tripped; its account already sat in the verdict row's `report_excerpt`. This module reads it back:
//
//   (i)   {@link extractRefusal} parses the CATEGORIZED `REFUSED:` block (the one grammar review.ts's
//         `parseCriterionRefusals` already defines — never a second dialect) from a `no_pr` row's
//         excerpt. Free prose that merely says "refused" is NOT a refusal; an excerpt without the
//         block yields `[]`, which is how an ordinary failed attempt keeps today's retry path.
//   (ii)  {@link draftRefusalAmendment} opens ONE plan-only amendment PR per task — a YAML comment
//         above the shard's `status:` line proposing the change the category implies and quoting the
//         worker's evidence — and {@link holdTaskForRefusal} holds the task from further dispatch.
//   (iii) an uncategorized `no_pr` is never a candidate ({@link noPrVerdictRowsFromLedger} only
//         nominates rows; `extractRefusal` decides), so it retries exactly as before.
//
// STANDING RULE 15: the amendment is a POINTER, not a correction. It adds a comment and edits no
// `claim:`/`proof:`/`files:` field; the Architect (through the ordinary review and LLM judge) makes
// the actual change. W1-T17680 is the one exception: a comment-only stale proof whose replacement the PR opener
// verified (fails at the merge base, passes at head) is written into that one `proof:` scalar.
// The PR carries NO `Remudero-Task:` trailer — a trailered merge would mark the refused task DONE,
// and this PR builds nothing.
//
// THE HOLD reuses the pre-dispatch terminal-refusal record (dispatch-repair.ts): the daemon skips a
// task while `state/dispatch-repair/<id>.json` is `escalated` for the task's CURRENT contract
// revision, and re-offers it the moment the task record changes. So the hold releases exactly when
// an Architect amends the task — never on a timer, and never on the comment-only amendment itself.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { readOpsCheckoutAtMain, type OpsCheckoutQuery } from "./ops-checkout-at-main.js";
import { resolveRepoLayout } from "./repo-layout.js";
import {
  preDispatchContractRevision,
  readPriorRefusal,
  recordedPreDispatchRevision,
  writePriorRefusal,
  type PreDispatchContractRevision,
} from "./dispatch-repair.js";
import type { Task } from "./plan.js";
import { taskContractRevision, type Escalation } from "./escalate.js";
import { escapeGrepLiteral, type PlanPrPreflightCheck, type PlanPrPreflightFinding } from "./plan-pr-emitter.js";
import { parseCriterionRefusals, REFUSAL_AMENDMENT_MARKER, type CriterionRefusalClass } from "./review.js";
import { isTaskShardName } from "./task-shard-name.js";

/** The ledger step {@link runSweep}'s call site writes once per handled refusal, and the ONLY thing
 *  {@link noPrVerdictRowsFromLedger} reads back to dedupe — one constant so writer and fold agree. */
export const REFUSAL_AMENDMENT_STEP = "refusal_amendment.drafted";

/** A refusal older than this is history, not a live block (a hand-fixed task keeps its last
 *  `no_pr` row forever). KIND: BACKSTOP — the latest-verdict fold is the primary control; this only
 *  keeps an abandoned row from holding a task. Data, not an inlined constant. */
export const REFUSAL_AMENDMENT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** The most criteria one report can refuse; bounds the parse, far above any real acceptance list. */
const MAX_REFUSED_CRITERIA = 64;

/** One categorized refusal a worker stated: which criterion (1-based, as written), the closed class,
 *  and the one-line evidence. */
export interface WorkerRefusal {
  readonly criterion: number;
  readonly refusalClass: CriterionRefusalClass;
  readonly detail: string;
}

/**
 * Parse the categorized `REFUSED:` lines out of a `no_pr` verdict's `report_excerpt`. Returns `[]`
 * for an absent excerpt, an excerpt with no block, and a block whose lines carry no closed class —
 * every "this was an ordinary failure" shape. It delegates to `parseCriterionRefusals` so the
 * grammar cannot drift from the one the review judge reads.
 */
export function extractRefusal(reportExcerpt: string | undefined): WorkerRefusal[] {
  if (typeof reportExcerpt !== "string" || reportExcerpt.trim() === "") return [];
  const parsed = parseCriterionRefusals(reportExcerpt, MAX_REFUSED_CRITERIA);
  const out: WorkerRefusal[] = [];
  parsed.forEach((refusal, index) => {
    if (refusal) out.push({ criterion: index + 1, refusalClass: refusal.class, detail: refusal.detail });
  });
  return out;
}

/** Bounds the excerpt a fix round's hand-off row carries; far above any real refusal block. */
const MAX_FIX_REFUSAL_EXCERPT_CHARS = 4000;

/**
 * W1-T9792: the categorized `REFUSED:` block out of a fix worker's report, for its `fix.needs_design`
 * row — undefined unless {@link extractRefusal} finds at least one categorized line, so a prose-only
 * NEEDS_DESIGN keeps its escalation and is never nominated.
 */
export function refusalExcerptFromFixReport(report: string | undefined): string | undefined {
  if (extractRefusal(report).length === 0) return undefined;
  const lines = report!.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*REFUSED:\s*$/.test(line));
  let end = start + 1;
  while (end < lines.length && lines[end]!.trim() !== "" && !/^\s*[A-Z][A-Z _-]+:/.test(lines[end]!)) end++;
  return lines.slice(start, end).join("\n").slice(0, MAX_FIX_REFUSAL_EXCERPT_CHARS);
}

/** Bounds the worker's reason inside a categorized line the harness writes for it. */
const MAX_NEEDS_DESIGN_DETAIL_CHARS = 500;

/**
 * W1-T12714: the categorized `REFUSED:` block for a NEEDS_DESIGN report the fix lane routes to an amendment when the
 * worker wrote none, so {@link noPrVerdictRowsFromLedger} nominates it. The criterion is the one the reason names, else 1.
 */
export function refusalExcerptForNeedsDesign(reason: string, refusalClass: CriterionRefusalClass): string | undefined {
  const detail = reason.replace(/\s+/g, " ").trim().slice(0, MAX_NEEDS_DESIGN_DETAIL_CHARS).trim();
  if (detail === "") return undefined;
  const criterion = Number(/\bcriteri(?:on|a)\s+(\d+)\b/i.exec(detail)?.[1] ?? 1);
  const excerpt = `REFUSED:\n${Math.min(Math.max(criterion, 1), MAX_REFUSED_CRITERIA)}. [${refusalClass}] ${detail}`;
  return extractRefusal(excerpt).length > 0 ? excerpt : undefined;
}

export type AmendmentKind = "close-unbuilt" | "widen-files" | "add-precondition" | "re-scope-criteria";

/** The change each closed refusal class implies. DATA, so a new class is a row, not a branch. */
export const REFUSAL_IMPLICATION: Readonly<Record<CriterionRefusalClass, { kind: AmendmentKind; proposal: string }>> = {
  "premise-rotted": {
    kind: "close-unbuilt",
    proposal: "the premise no longer holds at HEAD — close this task unbuilt, or restate the premise it should build on",
  },
  "outside-declared-files": {
    kind: "widen-files",
    proposal: "widen `files:` to cover the paths the change needs, or narrow the criteria to the declared files",
  },
  "needs-operator-input": {
    kind: "add-precondition",
    proposal: "record the operator decision the worker needs as a precondition, then re-dispatch",
  },
  "proof-unexecutable-at-head": {
    kind: "re-scope-criteria",
    proposal: "repair the criterion's proof so it is executable at HEAD, or re-scope the criterion",
  },
  "contradicts-another-criterion": {
    kind: "re-scope-criteria",
    proposal: "reconcile the contradicting criteria — re-scope one so both can hold at once",
  },
};

/** A build whose worker can have refused a criterion: it opened nothing (`no_pr`), or it committed the rest and its open was
 *  refused. The second carries a `report_excerpt` only when the worker's report held a categorized refusal. */
const endedOnARefusal = (row: Record<string, unknown>): boolean =>
  row.verdict === "no_pr" || (row.verdict === "failed" && row.stage === "pr_open.refused");

/** One `no_pr` verdict row nominated for parsing — not yet known to carry a refusal. */
export interface NoPrVerdictRow {
  readonly taskId: string;
  readonly runId: string;
  readonly reportExcerpt: string;
  /** A build verdict's `preDispatchContractRevision`, which a hold file may carry. */
  readonly contractRevision?: PreDispatchContractRevision;
  /** W1-T10337: a fix round's `taskContractRevision`. Another function wrote it, so it never enters a hold file. */
  readonly fixContractRevision?: string;
}

/** A nominated row whose excerpt carried at least one categorized refusal. */
export interface RefusalCandidate extends NoPrVerdictRow {
  readonly refusals: readonly WorkerRefusal[];
  readonly scopeRefusal?: NewPathScopeRefusal;
  /** Set when the refusing build had committed work, so its verdict row says `failed` rather than `no_pr`. */
  readonly sourceVerdict?: "failed";
  /** W1-T17680: a harness-verified replacement for a comment-only stale proof, written into the record's `proof:`. */
  readonly proofReplacement?: StaleProofReplacement;
}

const FIX_ROUND_REVISION = /^[a-f0-9]{64}$/;

/** W1-T10337: the refused and the live revision when `candidate` refused another contract than `task`'s, each read with
 *  the function that wrote the recorded one. No recorded revision, or one of another shape, is never superseded. PURE. */
export function supersededContract(candidate: NoPrVerdictRow, task: Task): { refused: string; live: string } | undefined {
  const { fixContractRevision: fix, contractRevision: build } = candidate;
  const [refused, live] = fix !== undefined ? [fix, taskContractRevision(task)]
    : build !== undefined ? [build, preDispatchContractRevision(task)] : [];
  return refused === undefined || live === undefined || refused === live ? undefined : { refused, live };
}

/** W1-T17680: the step the PR opener ledgers beside a stale proof's harness-derived replacement (W1-T10355). A row with
 *  `comment_only: true` carries a replacement the opener verified fails at the merge base and passes at head, so the
 *  refusal-amendment pass writes it instead of the opener paging anyone. */
export const STALE_PROOF_AMENDMENT_STEP = "pr.open_stale_proof_amendment";

/** W1-T17680: the comment-only stale proof a build was refused on, and the verified proof that replaces it. */
export interface StaleProofReplacement {
  readonly oldProof: string;
  readonly newProof: string;
  readonly branch: string;
  readonly headSha: string;
  /** W1-T17657: true when the old proof matched only comment lines (W1-T17680); absent for W1-T10355's unit-test proposal. */
  readonly commentOnly?: boolean;
  /** W1-T18389: true when the old proof named a test main already held and the build edited. */
  readonly editedTest?: boolean;
  /** True when the old proof named the new test of a task that adds only tests, which passes on main too. */
  readonly guardTest?: boolean;
}

/** The kinds whose replacement the opener left to the refusal-amendment pass, so it paged nobody for them. */
export const openerPagedNobody = (r: StaleProofReplacement): boolean =>
  r.commentOnly === true || r.editedTest === true || r.guardTest === true;

/** The rule behind each kind of verified replacement, named in the record comment and the plan PR. */
const replacementTask = (r: StaleProofReplacement): string =>
  r.commentOnly ? "W1-T17680" : r.editedTest ? "W1-T18389" : r.guardTest ? "test-only task" : "W1-T10355";

/** W1-T17657: the expedite reason a proof-replacing amendment writes, so the rebuilt task goes through the expedite lane. */
export const STALE_PROOF_EXPEDITE_REASON = "proof amended after a stale-proof refusal";

/**
 * W1-T17680: one candidate per task for the newest `comment_only` (W1-T18389: or `edited_test`, or `guard_test`) stale-proof replacement the opener ledgered, unless a
 * refusal-amendment row already settled that source run. Keyed on the build's run id, so a later refusal of the same task
 * is a new candidate. PURE.
 */
export function commentOnlyStaleProofCandidates(
  rows: ReadonlyArray<Record<string, unknown>>,
  nowMs: number,
  maxAgeMs: number = REFUSAL_AMENDMENT_MAX_AGE_MS,
): RefusalCandidate[] {
  const settled = new Set<string>();
  const latest = new Map<string, { runId: string; replacement: StaleProofReplacement }>();
  for (const row of rows) {
    if (typeof row.task_id !== "string") continue;
    if (row.step === REFUSAL_AMENDMENT_STEP && typeof row.source_run_id === "string") {
      settled.add(`${row.task_id}\u0000${row.source_run_id}`);
      continue;
    }
    if (row.step !== STALE_PROOF_AMENDMENT_STEP || (row.comment_only !== true && row.edited_test !== true && row.guard_test !== true)) continue;
    const { run_id: runId, proof, proposed_proof: proposed, branch, head_sha: headSha, ts } = row;
    if (typeof runId !== "string" || typeof proof !== "string" || typeof proposed !== "string" ||
      typeof branch !== "string" || typeof headSha !== "string") continue;
    const at = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    if (!Number.isFinite(at) || nowMs - at > maxAgeMs) continue;
    latest.set(row.task_id, { runId, replacement: { oldProof: proof, newProof: proposed, branch, headSha,
      ...(row.guard_test === true ? { guardTest: true } : row.edited_test === true ? { editedTest: true } : { commentOnly: true }) } });
  }
  const candidates: RefusalCandidate[] = [];
  for (const [taskId, { runId, replacement }] of latest) {
    if (settled.has(`${taskId}\u0000${runId}`)) continue;
    const detail = staleProofReplacementEvidence(taskId, replacement);
    candidates.push({ taskId, runId, reportExcerpt: detail,
      refusals: [{ criterion: 1, refusalClass: "proof-unexecutable-at-head", detail }], proofReplacement: replacement });
  }
  return candidates;
}

/**
 * W1-T17680: the page a replacement raises when the pass could NOT write it. The opener stayed quiet because the harness
 * would make the change, and the hold keeps the task from dispatch, so a silent failure here would strand the task.
 */
export function unwrittenStaleProofEscalation(taskId: string, runId: string, r: StaleProofReplacement, why: string): Escalation {
  return {
    class: "BLOCKED",
    taskId,
    runId,
    headSha: r.headSha,
    headDedup: "independent",
    summary: `${taskId}: a filed proof already passes at the merge base, and its verified replacement could not be written`,
    detail: `${staleProofReplacementEvidence(taskId, r)}\n\nThe refusal-amendment pass could not write it: ${why}. ` +
      "The task is held from dispatch until its record changes.",
    options: [
      { label: "amend-proof", detail: `amend ${taskId}'s proof \`${r.oldProof}\` to \`${r.newProof}\` in a plan-only PR.` },
      { label: "retire-task", detail: `retire ${taskId} if the proof shows the work is already on main.` },
    ],
    recommendation: "amend-proof",
    consequence: `${taskId} stays held and ${r.branch} stays PR-less.`,
  };
}

/**
 * W1-T17657: the newest W1-T10355 unit-test proposal the opener verified for `taskId` (at `headSha` when given): a
 * pr.open_stale_proof_amendment row without `comment_only` (W1-T17680's rows are written by the refusal-amendment pass
 * itself). Undefined when none was ledgered. PURE.
 */
export function verifiedProofProposal(
  rows: ReadonlyArray<Record<string, unknown>>, taskId: string, headSha?: string,
): StaleProofReplacement | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.step !== STALE_PROOF_AMENDMENT_STEP || row.task_id !== taskId || row.comment_only === true || row.edited_test === true || row.guard_test === true) continue;
    const { proof, proposed_proof: proposed, branch, head_sha: head } = row;
    if (typeof proof !== "string" || typeof proposed !== "string" || typeof branch !== "string" || typeof head !== "string") continue;
    if (headSha !== undefined && head !== headSha) continue;
    return { oldProof: proof, newProof: proposed, branch, headSha: head };
  }
  return undefined;
}

/**
 * W1-T17657: the candidate the escalation triage's plan_amendment_pr action drafts. With a verified proposal for the
 * escalated head it REPLACES the proof (and so is expedited); without one it is the pointer comment it always was. PURE.
 */
export function triageAmendmentCandidate(
  e: { taskId: string; runId: string; summary: string; detail: string },
  proofReplacement?: StaleProofReplacement,
): RefusalCandidate {
  return { taskId: e.taskId, runId: e.runId, reportExcerpt: e.detail,
    refusals: [{ criterion: 1, refusalClass: "proof-unexecutable-at-head", detail: e.summary }],
    ...(proofReplacement ? { proofReplacement } : {}) };
}

/**
 * W1-T17657: `taskId`'s record with `expedite: <reason>` above its `status:` line, unless the record already declares an
 * expedite (a reason someone wrote is never overwritten). Undefined when the record or its status line is missing. PURE.
 */
export function withExpediteReason(shardText: string, taskId: string, reason: string): string | undefined {
  const lines = shardText.split("\n");
  const idRe = new RegExp(`^\\s*(?:-\\s+)?id:\\s*["']?${taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*$`);
  const start = lines.findIndex((line) => idRe.test(line));
  if (start < 0) return undefined;
  let status = -1;
  for (let i = start + 1; i < lines.length && !/^\s*-\s+id:/.test(lines[i]!); i++) {
    if (/^\s*expedite\s*:/.test(lines[i]!)) return shardText;
    if (status < 0 && /^\s*status:/.test(lines[i]!)) status = i;
  }
  if (status < 0) return undefined;
  const indent = /^(\s*)/.exec(lines[status]!)?.[1] ?? "";
  lines.splice(status, 0, `${indent}expedite: ${JSON.stringify(reason)}`);
  return lines.join("\n");
}

function staleProofReplacementEvidence(taskId: string, r: StaleProofReplacement): string {
  const why = r.commentOnly ? "matched only comment lines"
    : r.editedTest ? "named a test main already held, which the build edited"
      : r.guardTest ? "named a new test that passes on main too, because this task adds only tests" : "already passed at the merge base";
  return `${taskId}: the filed proof \`${r.oldProof}\` ${why}, so branch ${r.branch} (head ${r.headSha}) ` +
    `could not open a PR. The harness verified \`${r.newProof}\` fails at the merge base and passes at that head.`;
}

/** W1-T18677: what `refusedBuildToReopen` (refused-build-head.ts) asks of whoever corrects a refused proof. OBSERVED 2026-12-24:
 *  a second edit reworded WRECK-T40's claim to fit its new proof, and the finished build was thrown away and built again. */
export const FINISHED_BUILD_KEPT_NOTE =
  "the finished build is kept and opened once the proof is corrected; a changed title or claim voids it, and the task is built anew";

function staleProofReplacementComment(taskId: string, runId: string, r: StaleProofReplacement, at: string): string[] {
  return [
    `${REFUSAL_AMENDMENT_MARKER}${taskId}, run ${runId}, ${at}): the harness replaced a ${r.commentOnly ? "comment-only " : ""}stale proof ` +
      `(${replacementTask(r)})`,
    `  was: ${r.oldProof}`,
    `  now: ${r.newProof} (fails at the merge base, passes at ${r.headSha} on ${r.branch})`,
    "  this task is held from dispatch until its record changes",
    `  ${FINISHED_BUILD_KEPT_NOTE}`,
  ];
}

const RECORD_PROOF_LINE = /^(\s*(?:-\s+)?proof:\s*)(\S.*?)\s*$/;

/**
 * W1-T17680: `taskId`'s record with the ONE `proof:` scalar that reads as `oldProof` rewritten to `newProof`, every other
 * byte kept. Undefined when the record holds no such line, or more than one (a guess would amend the wrong criterion). PURE.
 */
export function replaceRecordProof(shardText: string, taskId: string, oldProof: string, newProof: string): string | undefined {
  const lines = shardText.split("\n");
  const idRe = new RegExp(`^\\s*(?:-\\s+)?id:\\s*["']?${taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*$`);
  const start = lines.findIndex((line) => idRe.test(line));
  if (start < 0) return undefined;
  const hits: number[] = [];
  for (let i = start + 1; i < lines.length && !/^\s*-\s+id:/.test(lines[i]!); i++) {
    const match = RECORD_PROOF_LINE.exec(lines[i]!);
    if (!match) continue;
    let value: unknown;
    try {
      value = parseYaml(match[2]!);
    } catch {
      continue; // not a scalar this writer can read back; never the line to amend
    }
    if (typeof value === "string" && value.trim() === oldProof.trim()) hits.push(i);
  }
  if (hits.length !== 1) return undefined;
  const [at] = hits;
  lines[at!] = `${RECORD_PROOF_LINE.exec(lines[at!]!)![1]}${JSON.stringify(newProof)}`;
  return lines.join("\n");
}

/** W1-T5531: the preflight checks that read the plan TREE, so the same red on the amendment's base
 *  alone is main's — the title and the proof belong to the amendment. */
const MAIN_ATTRIBUTABLE_PREFLIGHT_CHECKS: ReadonlySet<PlanPrPreflightCheck> = new Set(["lint-plan", "shard-census"]);

/** True when every check that refused the amendment is a tree check that ALSO fails on its base
 *  (origin/main) alone — the amendment did not cause the red, so it is worth one retry. */
export function refusalIsMainCaused(
  amendmentFailures: readonly PlanPrPreflightFinding[],
  baseFailures: readonly PlanPrPreflightFinding[],
): boolean {
  return (
    amendmentFailures.length > 0 &&
    amendmentFailures.every((f) => MAIN_ATTRIBUTABLE_PREFLIGHT_CHECKS.has(f.check) && baseFailures.some((b) => b.check === f.check))
  );
}

/** W1-T5531: a source run's recorded amendment rows settle it unless its ONLY row is a main-red
 *  `preflight_refused` and `mainSha` (this pass's origin/main) has moved past the sha it ran on.
 *  An unread `mainSha` settles it too — never re-pay a preflight on a guess. */
function amendmentSettled(recorded: readonly Record<string, unknown>[], mainSha: string | undefined): boolean {
  if (recorded.length !== 1) return true;
  const [only] = recorded;
  if (only!.outcome !== "preflight_refused" || only!.main_red !== true) return true;
  return typeof only!.origin_main_sha !== "string" || mainSha === undefined || mainSha === only!.origin_main_sha;
}

/**
 * The LATEST verdict row per task, kept only when it is a recent {@link endedOnARefusal} row carrying an excerpt and no
 * amendment has already been recorded for that same source run (W1-T5531: a main-red refusal is
 * re-offered once, when `mainSha` has moved). A later verdict of any kind
 * (a merged PR, a failure) supersedes the refusal, so a task that moved on is never held for it.
 * W1-T9792: a fix round's newest `fix.needs_design` row carrying a REFUSED excerpt is nominated beside them.
 */
export function noPrVerdictRowsFromLedger(
  lines: ReadonlyArray<Record<string, unknown>>,
  nowMs: number,
  maxAgeMs: number = REFUSAL_AMENDMENT_MAX_AGE_MS,
  mainSha?: string,
): NoPrVerdictRow[] {
  const latest = new Map<string, Record<string, unknown>>();
  // W1-T9792: a fix round's hand-off, keyed per task; a later round with another outcome supersedes it.
  const latestFix = new Map<string, Record<string, unknown>>();
  const handled = new Map<string, Record<string, unknown>[]>();
  for (const line of lines) {
    const taskId = line.task_id;
    if (typeof taskId !== "string") continue;
    if (line.step === REFUSAL_AMENDMENT_STEP && typeof line.source_run_id === "string") {
      const key = `${taskId}\u0000${line.source_run_id}`;
      handled.set(key, [...(handled.get(key) ?? []), line]);
    } else if (line.step === "verdict") {
      latest.set(taskId, line);
    } else if (line.step === "fix.needs_design") {
      latestFix.set(taskId, line);
    } else if (line.step === "fix.done" && line.fix_outcome !== "NEEDS_DESIGN") {
      latestFix.delete(taskId);
    }
  }
  const out: NoPrVerdictRow[] = [];
  const nominate = (taskId: string, row: Record<string, unknown>, runId: unknown, revision: Partial<NoPrVerdictRow>): void => {
    const excerpt = row.report_excerpt;
    if (typeof excerpt !== "string" || typeof runId !== "string") return;
    const at = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
    // An undated or stale row is history — never a live block to hold a task for.
    if (!Number.isFinite(at) || nowMs - at > maxAgeMs) return;
    const recorded = handled.get(`${taskId}\u0000${runId}`);
    if (recorded && amendmentSettled(recorded, mainSha)) return;
    out.push({ taskId, runId, reportExcerpt: excerpt, ...revision });
  };
  for (const [taskId, row] of latest) if (endedOnARefusal(row)) {
    const contractRevision = recordedPreDispatchRevision(row.pre_dispatch_contract_revision);
    nominate(taskId, row, row.run_id, contractRevision !== undefined ? { contractRevision } : {});
  }
  // One source per round: the daemon run id is shared by every PR the pass touched, so the head names the round.
  for (const [taskId, row] of latestFix) {
    if (typeof row.run_id === "string" && typeof row.head_sha === "string") {
      nominate(taskId, row, `${row.run_id}@${row.head_sha}`, typeof row.contract_revision === "string" &&
        FIX_ROUND_REVISION.test(row.contract_revision) ? { fixContractRevision: row.contract_revision } : {});
    }
  }
  return out;
}

/** A task that is finished or already blocked has nothing left to hold or amend. */
export function taskAwaitsAmendment(task: Pick<Task, "status"> | undefined): boolean {
  return task !== undefined && task.status !== "done" && task.status !== "merged" && task.status !== "blocked";
}

/** The canonical verdict text the hold record carries. */
export function refusalHoldVerdict(refusals: readonly WorkerRefusal[]): string {
  return refusals.map((r) => `worker-refusal [${r.refusalClass}] criterion ${r.criterion}: ${r.detail}`).join("\n");
}

/**
 * Hold `task` from further dispatch until its record changes. Writes the SAME terminal record the
 * pre-dispatch guard writes, so the daemon's existing `isTerminalPreDispatchRefusalHeld` filter is
 * the whole enforcement — no second hold mechanism. Idempotent.
 */
export function holdTaskForRefusal(
  stateRoot: string, task: Task, refusals: readonly WorkerRefusal[], sourceRunId?: string, sourceContractRevision?: PreDispatchContractRevision,
  scopeRefusal?: NewPathScopeRefusal,
): void {
  const prior = readPriorRefusal(stateRoot, task.id);
  if (sourceRunId !== undefined) {
    const recorded = readWorkerRefusalHold(stateRoot, task.id);
    if (recorded?.sourceRunId === sourceRunId) return;
  }
  writePriorRefusal(stateRoot, task.id, {
    verdict: scopeRefusal ? scopeRefusalEvidence(scopeRefusal) : refusalHoldVerdict(refusals),
    attempts: (prior?.attempts ?? 0) + 1,
    escalated: true,
    preDispatchContractRevision: sourceContractRevision ?? preDispatchContractRevision(task),
    ...(sourceRunId !== undefined ? { sourceRunId } : {}),
  });
}

export interface CategorizedRefusalRejoin {
  sourceRunId: string;
  refusedContractRevision: string;
  contractRevision: string;
  receiptRecorded: boolean;
  sourceVerdict?: "failed";
}

function readWorkerRefusalHold(stateRoot: string, taskId: string): {
  verdict: string; escalated: boolean; preDispatchContractRevision: string; sourceRunId?: string;
} | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(stateRoot, "dispatch-repair", `${taskId}.json`), "utf8"));
    if (typeof raw.verdict !== "string" || raw.escalated !== true || typeof raw.attempts !== "number" ||
      recordedPreDispatchRevision(raw.preDispatchContractRevision) === undefined ||
      (raw.sourceRunId !== undefined && typeof raw.sourceRunId !== "string")) return undefined;
    return raw;
  } catch (error) {
    // Missing, corrupt or unreadable evidence cannot verify a release of an independent failure.
    return undefined;
  }
}

export function activeCategorizedRefusal(
  taskId: string,
  rows: ReadonlyArray<Record<string, unknown>>,
): RefusalCandidate | undefined {
  let verdict: Record<string, unknown> | undefined;
  let start: Record<string, unknown> | undefined;
  for (const row of rows) {
    if (row.task_id !== taskId && row.task !== taskId) continue;
    if (row.step === "verdict") verdict = row;
    if (row.step === "run.start") start = row;
  }
  if (verdict === undefined || !endedOnARefusal(verdict) || typeof verdict.run_id !== "string" || !verdict.run_id ||
    start?.run_id !== verdict.run_id) return undefined;
  const reportExcerpt = typeof verdict.report_excerpt === "string" ? verdict.report_excerpt : "";
  const refusals = extractRefusal(reportExcerpt);
  if (refusals.length === 0) return undefined;
  const contractRevision = recordedPreDispatchRevision(verdict.pre_dispatch_contract_revision);
  return { taskId, runId: verdict.run_id, reportExcerpt, refusals, ...(contractRevision !== undefined ? { contractRevision } : {}),
    ...(verdict.verdict === "failed" ? { sourceVerdict: "failed" } : {}) };
}

/** The contract revision of the hold `source` wrote, or undefined when the task has no such hold. */
function heldRefusalRevision(stateRoot: string, taskId: string, source: RefusalCandidate, amendmentRecorded: boolean): string | undefined {
  const hold = readWorkerRefusalHold(stateRoot, taskId);
  if (!hold || hold.verdict !== refusalHoldVerdict(source.refusals)) return undefined;
  if (source.contractRevision !== undefined && source.contractRevision !== hold.preDispatchContractRevision) return undefined;
  const ownsHold = hold.sourceRunId === source.runId || (hold.sourceRunId === undefined && amendmentRecorded);
  return ownsHold ? hold.preDispatchContractRevision : undefined;
}

/** Join the latest failure to its persisted refusal; a later start spends this source's opportunity. */
export function categorizedRefusalRejoin(
  stateRoot: string,
  task: Task,
  rows: ReadonlyArray<Record<string, unknown>>,
  source = activeCategorizedRefusal(task.id, rows),
): CategorizedRefusalRejoin | undefined {
  if (!source) return undefined;
  const block = rows.findLast((row) => (row.task_id === task.id || row.task === task.id) && row.step === "dispatch.blocked_independent");
  if (block && (block.run_id !== source.runId || block.verdict !== (source.sourceVerdict ?? "no_pr"))) return undefined;
  const sourceRunId = source.runId;
  const recorded = rows.filter((row) => row.task_id === task.id && row.step === REFUSAL_AMENDMENT_STEP && row.source_run_id === sourceRunId);
  const refusedContractRevision = heldRefusalRevision(stateRoot, task.id, source, recorded.length > 0) ??
    // W1-T10337: a superseded refusal wrote no hold, so the verdict's own revision is the evidence that releases its block.
    (recorded.some((row) => row.outcome === "superseded_contract") ? source.contractRevision : undefined);
  const contractRevision = preDispatchContractRevision(task);
  if (refusedContractRevision === undefined || refusedContractRevision === contractRevision) return undefined;
  return {
    sourceRunId,
    refusedContractRevision,
    contractRevision,
    ...(source.sourceVerdict === undefined ? {} : { sourceVerdict: source.sourceVerdict }),
    receiptRecorded: rows.some((row) => row.task_id === task.id && row.step === "dispatch.harness_commit_retry" &&
      row.original_refusal === "categorized_worker_refusal" && row.original_run_id === sourceRunId &&
      row.refused_contract_revision === refusedContractRevision && row.contract_revision === contractRevision),
  };
}

/** The comment block a shard gains: one proposal + evidence pair per refusal. */
export function refusalAmendmentComment(
  taskId: string,
  runId: string,
  refusals: readonly WorkerRefusal[],
  at: string,
): string[] {
  const lines: string[] = [];
  for (const r of refusals) {
    const implied = REFUSAL_IMPLICATION[r.refusalClass];
    lines.push(
      `${REFUSAL_AMENDMENT_MARKER}${taskId}, run ${runId}, ${at}): the worker refused criterion ${r.criterion} ` +
        `[${r.refusalClass}] — proposed ${implied.kind}: ${implied.proposal}`,
      `  worker evidence: ${r.detail}`,
    );
  }
  lines.push("  this task is held from dispatch until its record changes; an Architect must make the change above");
  return lines;
}

/** The pointer's hold line as a shard carries it (`insertRefusalAmendment` prefixes `# `): the refusal pointer's wording
 *  after three spaces of lead, and the new-path scope refusal's shorter one after one. */
const REFUSAL_HOLD_LINE = /^( *# {1,3})this task is held from dispatch until its record changes(?:; an Architect must make the change above)?[ \t]*$/gm;
const REFUSAL_HOLD_RELEASED = /^( *# {3})this task's record changed on \S+ under redesign signature [a-f0-9]{16}; the refusal above no longer holds it[ \t]*$/gm;

/**
 * W1-T13398: the shard text with each pointer hold line rewritten to say WHEN and under WHICH redesign signature the
 * record changed, so a queued record that still carries `held from dispatch until its record changes` has not changed
 * since its refusal. The hold itself is keyed on parsed fields (readWorkerRefusalHold), never on this comment, so the
 * rewrite changes no dispatch decision. A shard with no such line comes back byte for byte.
 */
export function refusalHoldRecordChanged(shardText: string, signature: string, date: string): string {
  return shardText.replace(REFUSAL_HOLD_LINE, (_line, lead: string) =>
    `${lead}this task's record changed on ${date} under redesign signature ${signature}; the refusal above no longer holds it`);
}

/**
 * W1-T13398: a refusal pointer as the worker wrote it. The redesign gardener signs the pointer's text as evidence, so a
 * pointer whose hold line {@link refusalHoldRecordChanged} rewrote is read back to its refused wording first: the
 * rewrite is the record's change, never new evidence, and the signature the Architect answered stays the same.
 */
export function refusalPointerAsRefused(pointer: string): string {
  return pointer.replace(REFUSAL_HOLD_RELEASED, "$1this task is held from dispatch until its record changes; an Architect must make the change above");
}

const REFUSAL_POINTER = /the worker refused criterion (\d+) \[([a-z-]+)\]/;
const REFUSAL_EVIDENCE = /^ *# {3}worker evidence: (.*)$/;

/** One criterion a worker refused, with the sentence it gave as evidence. */
export interface LiveRefusal { criterion: number; class: string; evidence: string }

/**
 * W1-T16983: the shard's refusals, split by whether their hold still stands. A run of pointers shares the one hold line
 * that closes it, so the lines are read in order: a hold line makes its run live, and a released line makes it amended,
 * which is a redesign's answer to it. PURE.
 */
export function refusalsByHold(shardText: string): { live: LiveRefusal[]; amended: LiveRefusal[] } {
  const live: LiveRefusal[] = [];
  const amended: LiveRefusal[] = [];
  let run: LiveRefusal[] = [];
  for (const line of shardText.split("\n")) {
    const named = line.includes(REFUSAL_AMENDMENT_MARKER) ? REFUSAL_POINTER.exec(line) : null;
    if (named !== null) run.push({ criterion: Number(named[1]), class: named[2]!, evidence: "" });
    else if (line.search(REFUSAL_HOLD_LINE) === 0) { live.push(...run); run = []; }
    else if (line.search(REFUSAL_HOLD_RELEASED) === 0) { amended.push(...run); run = []; }
    else if (run.length > 0) run.at(-1)!.evidence ||= REFUSAL_EVIDENCE.exec(line)?.[1] ?? "";
  }
  return { live, amended };
}

/** The refusals whose hold still stands. PURE. */
export const liveRefusals = (shardText: string): LiveRefusal[] => refusalsByHold(shardText).live;

/** The classes of {@link liveRefusals}. PURE. */
export function liveRefusalClasses(shardText: string): Set<string> {
  return new Set(liveRefusals(shardText).map((refusal) => refusal.class));
}

/**
 * Insert `comment` as YAML comments directly above the `status:` line of `taskId`'s record, so the
 * pointer sits in the task without touching any criterion field. `undefined` when the record or its
 * `status:` line cannot be found — the shard has drifted and flagging a guessed line would
 * misattribute the amendment.
 */
export function insertRefusalAmendment(shardText: string, taskId: string, comment: readonly string[]): string | undefined {
  const lines = shardText.split("\n");
  const idRe = new RegExp(`^\\s*(?:-\\s+)?id:\\s*["']?${taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*$`);
  const idIdx = lines.findIndex((line) => idRe.test(line));
  if (idIdx < 0) return undefined;
  let statusIdx = -1;
  for (let i = idIdx + 1; i < lines.length; i++) {
    // The next record starts at the next `- id:` — never wander into a neighbour's status.
    if (/^\s*-\s+id:/.test(lines[i])) break;
    if (/^\s*status:/.test(lines[i])) {
      statusIdx = i;
      break;
    }
  }
  if (statusIdx < 0) return undefined;
  const indent = /^(\s*)/.exec(lines[statusIdx])?.[1] ?? "";
  lines.splice(statusIdx, 0, ...comment.map((c) => `${indent}# ${c}`));
  return lines.join("\n");
}

/** Every seam {@link draftRefusalAmendment} touches, so the unit tests need no git, gh or disk. */
export interface RefusalAmendmentIo {
  readonly readShard: (taskId: string) => { relPath: string; text: string } | undefined;
  /** W1-T12199: an amendment that waits for its landing has no pull request yet. */
  readonly probeExisting: (branch: string) => { prUrl?: string } | undefined | Promise<{ prUrl?: string } | undefined>;
  readonly openAmendmentPr: (input: {
    branch: string;
    shardRelPath: string;
    amendedText: string;
    title: string;
    commitBody: string;
    prIntro: string;
    claim: string;
    proof: string;
  }) => { prUrl?: string } | Promise<{ prUrl?: string }>;
  readonly nowIso: () => string;
}

export type RefusalAmendmentOutcome =
  | "drafted"
  | "waiting"
  | "deduped"
  | "no_shard"
  | "text_drift"
  | "already_flagged"
  | "task_closed"
  | "superseded_contract"
  | "lookup_unreadable"
  | "error";

export interface RefusalAmendmentResult {
  readonly taskId: string;
  readonly sourceRunId: string;
  readonly outcome: RefusalAmendmentOutcome;
  readonly prUrl?: string;
  /** W1-T17753: true when the amendment writes a new proof in place of the refused one; absent when it adds a pointer comment. */
  readonly proofReplaced?: boolean;
  readonly classes: readonly CriterionRefusalClass[];
  readonly error?: string;
  readonly code?: string;
  /** W1-T10337: the two revisions a `superseded_contract` outcome was decided on. */
  readonly superseded?: { readonly refused: string; readonly live: string };
}

/** The stable per-task branch: a second draft before the first PR lands DEDUPES on it. */
export function refusalAmendmentBranch(taskId: string): string {
  return `refusal-amendment/${taskId}`;
}

/** The PR-body proof: a BRE grep for the comment prefix of this run only. */
export function refusalAmendmentProof(taskId: string, runId: string, relPath: string): string {
  return `grep: ${escapeGrepLiteral(`${REFUSAL_AMENDMENT_MARKER}${taskId}, run ${runId},`)} in ${relPath}`;
}

/** Draft the ONE plan-only amendment PR for `candidate`. Never throws: a failure is an `error`
 *  outcome the caller leaves un-ledgered so the next pass retries. */
export async function draftRefusalAmendment(
  candidate: RefusalCandidate,
  io: RefusalAmendmentIo,
): Promise<RefusalAmendmentResult> {
  const { taskId, runId, refusals, scopeRefusal, proofReplacement } = candidate;
  const base = { taskId, sourceRunId: runId, classes: refusals.map((r) => r.refusalClass) };
  try {
    const shard = io.readShard(taskId);
    if (!shard) return { ...base, outcome: "no_shard" };
    if (shard.text.includes(`${REFUSAL_AMENDMENT_MARKER}${taskId}, run ${runId},`)) return { ...base, outcome: "already_flagged" };
    const branch = refusalAmendmentBranch(taskId);
    const existing = await io.probeExisting(branch);
    if (existing) return { ...base, outcome: "deduped", prUrl: existing.prUrl };
    if (proofReplacement) return await draftStaleProofReplacement(candidate, proofReplacement, shard, branch, io, base);
    const amendedText = insertRefusalAmendment(
      shard.text,
      taskId,
      scopeRefusal ? scopeRefusalComment(scopeRefusal, runId, io.nowIso()) : refusalAmendmentComment(taskId, runId, refusals, io.nowIso()),
    );
    if (amendedText === undefined) return { ...base, outcome: "text_drift" };
    const summary = scopeRefusal ? scopeRefusalEvidence(scopeRefusal) : refusals.map((r) => `criterion ${r.criterion} [${r.refusalClass}]: ${r.detail}`).join("\n");
    const created = await io.openAmendmentPr({
      branch,
      shardRelPath: shard.relPath,
      amendedText,
      title: `chore(plan): propose an amendment for ${taskId} from its worker's refusal`,
      commitBody:
        `The worker for ${taskId} refused instead of building, and the harness would otherwise have ` +
        `re-dispatched it as a failed attempt until its breaker tripped. This filing records the ` +
        `refusal beside the task and holds the task from dispatch until its record changes.`,
      prIntro: scopeRefusal ? scopeRefusalIntro(summary) :
        `AUTOMATED PLAN AMENDMENT (W1-T4838): the worker for ${taskId} stated a categorized refusal ` +
        `(run ${runId}) rather than failing:\n\n${summary}\n\nThis plan-only PR adds a comment beside ` +
        `the task proposing the change each category implies; it edits no claim, proof or files field. ` +
        `An Architect makes the change — nothing here is merged unreviewed.`,
      claim: `the shard records the worker's refusal of ${taskId} and the amendment it implies`,
      proof: refusalAmendmentProof(taskId, runId, shard.relPath),
    });
    return created.prUrl ? { ...base, outcome: "drafted", prUrl: created.prUrl } : { ...base, outcome: "waiting" };
  } catch (e) {
    return { ...base, outcome: "error", error: String((e as Error)?.message ?? e) };
  }
}

/** W1-T17680: the amendment that REPLACES a comment-only stale proof: the record's proof scalar plus its marker comment. */
async function draftStaleProofReplacement(
  candidate: RefusalCandidate,
  r: StaleProofReplacement,
  shard: { relPath: string; text: string },
  branch: string,
  io: RefusalAmendmentIo,
  base: Pick<RefusalAmendmentResult, "taskId" | "sourceRunId" | "classes">,
): Promise<RefusalAmendmentResult> {
  const { taskId, runId } = candidate;
  const commented = insertRefusalAmendment(shard.text, taskId, staleProofReplacementComment(taskId, runId, r, io.nowIso()));
  const replaced = commented === undefined ? undefined : replaceRecordProof(commented, taskId, r.oldProof, r.newProof);
  // W1-T17657: the rebuilt task has paid for one build already, so it goes ahead of fresh work through the expedite lane.
  const amendedText = replaced === undefined ? undefined : withExpediteReason(replaced, taskId, STALE_PROOF_EXPEDITE_REASON);
  if (amendedText === undefined) return { ...base, outcome: "text_drift" };
  const created = await io.openAmendmentPr({
    branch,
    shardRelPath: shard.relPath,
    amendedText,
    title: `chore(plan): replace ${taskId}'s ${r.commentOnly ? "comment-only " : ""}stale proof`,
    commitBody:
      `${staleProofReplacementEvidence(taskId, r)} This filing replaces that proof, expedites the task, and holds it ` +
      "until the record changes.",
    prIntro:
      `AUTOMATED PROOF AMENDMENT (${replacementTask(r)}): ${staleProofReplacementEvidence(taskId, r)}\n\n` +
      "This plan-only PR replaces that one `proof:` scalar, sets the task's expedite reason when it has none (W1-T17657), " +
      "and adds a comment beside the task. It edits no claim or files field.",
    claim: `the shard records the harness's replacement of ${taskId}'s stale proof`,
    proof: refusalAmendmentProof(taskId, runId, shard.relPath),
  });
  return created.prUrl ? { ...base, outcome: "drafted", prUrl: created.prUrl, proofReplaced: true }
    : { ...base, outcome: "waiting", proofReplaced: true };
}

/**
 * W1-T17753: whether `taskId`'s record in `text` no longer holds `refusedProof`. False when the text cannot be read as that
 * task's record: only a proof seen to be gone counts as replaced.
 */
export function recordReplacedProof(text: string, taskId: string, refusedProof: string): boolean {
  let records: unknown;
  try {
    records = parseYaml(text);
  } catch {
    return false; // a record that does not parse proves nothing about its proofs
  }
  const record = (Array.isArray(records) ? records as unknown[] : []).find((r) => (r as { id?: unknown } | null)?.id === taskId);
  const criteria = (record as { acceptance?: unknown } | undefined)?.acceptance;
  const proofs = Array.isArray(criteria) ? criteria.map((c) => (c as { proof?: unknown } | null)?.proof) : [];
  return proofs.length > 0 && proofs.every((proof) => typeof proof === "string" && proof.trim() !== refusedProof.trim());
}

/**
 * W1-T12199: what the escalation triage reports for a proof amendment: its PR, or that it waits for the next task-file landing.
 * W1-T17753: an amendment that left the refused proof in place fixed nothing, so it gives no receipt and the page stays.
 */
export function planAmendmentReceipt(
  taskId: string, result: { outcome: string; prUrl?: string; proofReplaced?: boolean } | undefined,
): string {
  if (result !== undefined && ["drafted", "waiting", "deduped"].includes(result.outcome) && result.proofReplaced !== true) {
    const amendment = result.prUrl ?? `the amendment for ${taskId} that waits for the next landing pull request`;
    throw new Error(`the refused proof is unchanged: ${amendment} does not replace it, so the task stays held`);
  }
  if (result?.prUrl) return `${result.prUrl} proposes the proof amendment; decline the PR to undo`;
  if (result?.outcome === "waiting" || result?.outcome === "deduped") {
    return `the proof amendment for ${taskId} waits for the next landing pull request of task files; remove its staged file to undo`;
  }
  throw new Error(`amendment not opened: ${result?.outcome ?? "unavailable"}`);
}

/** Read the task's shard file (or the monolith) from `repoDir`, both located through
 *  resolveRepoLayout rather than an inline house path — the disk half of io.readShard. */
export function readTaskShard(repoDir: string, taskId: string): { relPath: string; text: string } | undefined {
  const layout = resolveRepoLayout(repoDir);
  const shardDir = join(layout.planDir, "tasks.d");
  let shardRel: string | undefined;
  try {
    shardRel = readdirSync(shardDir)
      .filter((f) => isTaskShardName(f, taskId) && /\.ya?ml$/.test(f))
      .map((f) => relative(repoDir, join(shardDir, f)).split(sep).join("/"))[0];
  } catch {
    /* the shard directory is unreadable — fall through to the monolith */
  }
  if (!shardRel) {
    const monolith = layout.planMonolith;
    if (existsSync(monolith) && readFileSync(monolith, "utf8").includes(`id: ${taskId}\n`)) {
      shardRel = relative(repoDir, monolith).split(sep).join("/");
    }
  }
  if (!shardRel) return undefined;
  return { relPath: shardRel, text: readFileSync(join(repoDir, shardRel), "utf8") };
}

/** The ops-checkout query for `taskId`'s shard file in `repoDir`'s task shard directory (resolveRepoLayout). */
export function taskShardQuery(repoDir: string, taskId: string): OpsCheckoutQuery {
  const dir = relative(repoDir, join(resolveRepoLayout(repoDir).planDir, "tasks.d")).split(sep).join("/");
  return { dir, match: (name) => isTaskShardName(name, taskId) && /\.ya?ml$/.test(name) };
}

/** The task's shard file at `repoDir`'s origin main, fetched first through `runGit` (rooted at
 *  `repoDir`): undefined when main has no file for the task; any git failure throws. */
export async function readTaskShardAtMain(
  repoDir: string,
  taskId: string,
  runGit: (args: string[]) => Promise<string>,
): Promise<{ relPath: string; text: string } | undefined> {
  const [first] = (await readOpsCheckoutAtMain(repoDir, taskShardQuery(repoDir, taskId), runGit)).files;
  return first === undefined ? undefined : { relPath: first[0], text: first[1].text };
}

export interface NewPathScopeRefusal {
  taskId: string;
  prNumber: number;
  head: string;
  paths: readonly string[];
  revision: string;
}

const validScopePath = (path: string) =>
  /^[\w@.-]+(?:\/[\w@.-]+)*$/.test(path) && path.split("/").every((part) => part !== "." && part !== "..");

/** Accept the exact missing-path refusal, with the selectability warning introduced by the amendment's own repark. */
export function newPathScopeRefusalPaths(
  taskId: string, refusal: { reason: string; detail: string }, requested: readonly string[],
): string[] {
  if (refusal.reason !== "amended-shard-lint") return [];
  const admission = "machine-filing-admission: ";
  const repark = `task ${taskId} is not selectable by runnableCandidates under the current releasedIds: ` +
    `task ${taskId} is verify:human — not auto-runnable by the proto-runner; `;
  const missing = `task ${taskId} declares file path(s) that exist in neither the checkout nor the base tree: `;
  const direct = admission + missing;
  const afterRepark = admission + repark + missing;
  const prefix = refusal.detail.startsWith(afterRepark) ? afterRepark : direct;
  if (!refusal.detail.startsWith(prefix)) return [];
  const paths = refusal.detail.slice(prefix.length).split(", ");
  return paths.every((path) => validScopePath(path) && requested.includes(path)) ? [...new Set(paths)] : [];
}

function readNewPathScopeRefusal(row: Record<string, unknown>): NewPathScopeRefusal | undefined {
  const { task_id: taskId, pr_number: prNumber, head_sha: head, paths, contract_revision: revision } = row;
  if (row.step !== "fix.scope_amendment" || row.outcome !== "new-path-amendment-needed" ||
      // Keep in sync with plan.ts TASK_ID_SHAPE: valid plan ids span task families and may
      // include alphanumeric suffixes (for example W1-T9a and PORTAL-T4).
      typeof taskId !== "string" || !/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/.test(taskId) ||
      typeof prNumber !== "number" || !Number.isSafeInteger(prNumber) || prNumber <= 0 ||
      typeof head !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
      typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
      !Array.isArray(paths) || paths.length === 0 || !paths.every((path) => typeof path === "string" && validScopePath(path))) return undefined;
  return { taskId, prNumber, head, paths, revision };
}

/** A new PR head cannot release a hold on the same task contract. */
export function activeNewPathScopeRefusal(
  rows: ReadonlyArray<Record<string, unknown>>, taskId: string, prNumber: number, revision: string | undefined,
): NewPathScopeRefusal | undefined {
  const request = rows.findLast((row) => row.task_id === taskId && row.pr_number === prNumber &&
    row.step === "fix.scope_amendment" && row.outcome === "new-path-amendment-needed");
  const refusal = request && readNewPathScopeRefusal(request);
  return refusal && (revision === undefined || revision === refusal.revision) ? refusal : undefined;
}

export function newPathScopeRefusalCandidates(
  rows: ReadonlyArray<Record<string, unknown>>, currentRevision: (taskId: string) => string | undefined,
): RefusalCandidate[] {
  const completed = new Set(rows.filter((row) => row.step === REFUSAL_AMENDMENT_STEP && typeof row.pr_url === "string")
    .map((row) => row.source_run_id));
  const latest = new Map<string, NewPathScopeRefusal>();
  for (const row of rows) {
    const request = readNewPathScopeRefusal(row);
    if (request) latest.set(request.taskId, request);
  }
  const candidates: RefusalCandidate[] = [];
  for (const scopeRefusal of latest.values()) {
    if (currentRevision(scopeRefusal.taskId) !== scopeRefusal.revision) continue;
    const runId = `new-path-${scopeRefusal.prNumber}-${scopeRefusal.head}-${scopeRefusal.revision.slice(-12)}`;
    if (completed.has(runId)) continue;
    candidates.push({ taskId: scopeRefusal.taskId, runId, reportExcerpt: scopeRefusalEvidence(scopeRefusal), refusals: [], scopeRefusal });
  }
  return candidates;
}

function scopeRefusalEvidence(scope: NewPathScopeRefusal): string {
  return `PR #${scope.prNumber} at ${scope.head} needs new paths ${scope.paths.join(", ")}. ` +
    "Save that head as a recovery ref and file a successor that declares those paths.";
}

function scopeRefusalComment(scope: NewPathScopeRefusal, runId: string, at: string): string[] {
  return [
    `${REFUSAL_AMENDMENT_MARKER}${scope.taskId}, run ${runId}, ${at}): new-path scope refusal`,
    scopeRefusalEvidence(scope),
    "this task is held from dispatch until its record changes",
  ];
}

function scopeRefusalIntro(evidence: string): string {
  return `The fix round could not add new paths under the current task record.\n\n${evidence}\n\n` +
    "This amendment adds a comment beside the task.";
}
