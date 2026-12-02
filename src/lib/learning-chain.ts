import { createHash } from "node:crypto";
import { ciLearningGateOf } from "./ci-lesson-recurrence.js";
import { PR_PENDING_PLACEHOLDER, usesUntaskedReviewMetadata } from "./untasked-review.js";

/**
 * W1-T15383 — EACH LESSON MEASURED END TO END: finding class -> filed task -> that task's merge -> recurrence after it.
 *
 * ci-lesson-recurrence.ts judges a lesson against every PR numbered above its highest evidence PR and calls a lesson
 * landed when its shard is on main. Neither is the lesson's effect: a PR opened before the lesson's implementation
 * merged could not have been taught by it. review-finding-outcomes.ts follows a finding only across later heads of
 * ONE PR, because its lineage key carries the PR URL. This fold joins the links nothing joined:
 *
 *   - a lesson's class is its origin's: `ci-learning:<pr>[#rN]:<gate>` -> `ci:<gate>`, `review-finding:<key>` -> `review:<key>`;
 *   - its task's merge is the earliest merged PR carrying the `Remudero-Task: <id>` trailer, never the shard landing;
 *   - its recurrence window opens AT THAT MERGE, in the merging PR's repository, over PRs opened after it;
 *   - a review finding's class is task-free: category, path and normalized mechanism, never the PR-scoped lineage key.
 *
 * INVARIANT unmerged-is-unmeasurable: a lesson whose task never merged, or that no later PR has exposed, reads
 * `unmeasurable`. `held` is a claim over a non-empty exposed set or it is not made.
 *
 * PURE: ledger rows, filed shards and merged-PR facts are handed in. No clock, no network, no fixed window or count.
 */

/** The ledger fields this fold reads. `repo` is the row's PR repository, or its source's when the row names none. */
export interface LearningChainRow {
  repo: string;
  step: string;
  taskId: string | null;
  prNumber: number | null;
  /** review.finding: the task-free class key ({@link reviewFindingClassKey}); null when the receipt lacks a field. */
  findingClassKey?: string | null;
  /** fix.dispatch: the check names its `ci_failures` carried. */
  ciFailureChecks?: readonly string[];
  handFixClassKey?: string;
  /** CI corpus observations name each gate. Review exposure requires a complete finding capture. */
  observedClasses?: readonly string[];
}

/** A filed task record: only an origin naming a finding class makes it a lesson. */
export interface LearningChainTask {
  id: string;
  origin?: string;
  ci_learning_prs?: readonly number[];
}

/** One pull request as GitHub reported it: when it opened, when it merged, and the task trailers it carries. */
export interface LearningChainPull {
  repo: string;
  number: number;
  createdAt: string | null;
  mergedAt: string | null;
  trailerTaskIds: readonly string[];
  headRef?: string | null;
}

export interface LearningChainInput {
  rows: readonly LearningChainRow[];
  /** `undefined` means no shard set was supplied: the unlessoned count is then not a claim that none was filed. */
  tasks?: readonly LearningChainTask[];
  /** A partial catalog can identify filed lessons but cannot establish that no lesson was filed. */
  catalogComplete?: boolean;
  pulls: readonly LearningChainPull[];
}

export type LearningChainVerdict = "held" | "recurred" | "unmeasurable";

export interface LearningChainEntry {
  class: string;
  kind: "ci" | "hand-fix" | "review";
  taskId: string;
  origin: string;
  /** The earliest merge of a PR carrying this task's trailer; absent when none merged. */
  mergedAt?: string;
  mergedPr?: string;
  verdict: LearningChainVerdict;
  evidence: {
    /** Why the verdict is `unmeasurable`, when it is. */
    reason?: "task-not-merged" | "no-pr-opened-after-merge" | "no-observed-class-exposure";
    /** PRs in the merging repository opened after the merge, excluding the lesson task's own, that carry an observed
     *  class-relevant outcome from a complete ledger read (or raised the class). A PR's mere existence is not exposure. */
    exposedPrs: number;
    /** Those of them on which the class recurred, as `owner/repo#n`, ascending. */
    recurredPrs: string[];
    /** CI lessons only: the evidence PRs the shard names, kept to show the window does NOT open at them. */
    evidencePrs?: number[];
  };
}

export interface LearningChainReport {
  basis: "task-merge-window";
  lessonsSupplied: boolean;
  chains: LearningChainEntry[];
  /** Positive control for the count below: distinct review finding classes the fold saw at all. */
  reviewClassesSeen: number;
  /** Classes raised on two or more distinct tasks' PRs without a filed lesson. Null when the inventory is incomplete. */
  unlessonedRecurringReviewClasses: number | null;
  verdicts: Record<LearningChainVerdict, number>;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Mechanism text is a reviewer's prose: case, punctuation, quoting and line numbers vary between two raisings of one
 *  defect, so only the word sequence is kept. */
export function normalizeFindingMechanism(mechanism: string): string {
  return mechanism.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ")
    .filter((word) => word.length > 0 && !/^\d+$/.test(word)).join(" ");
}

/** The task-free class key of a review finding: category, anchor path and normalized mechanism. No PR, head,
 *  criterion or line, so the same defect raised on another task's PR carries the same key. */
export function reviewFindingClassKey(finding: { category: unknown; path: unknown; mechanism: unknown }): string | null {
  const { category, path, mechanism } = finding;
  if (typeof category !== "string" || !category || typeof path !== "string" || !path || typeof mechanism !== "string") return null;
  const normalized = normalizeFindingMechanism(mechanism);
  return normalized ? sha256(JSON.stringify([category, path, normalized])) : null;
}

/** A lesson's finding class, from its origin; `undefined` for an origin that names none. */
export function lessonClassOf(origin: string | undefined): { class: string; kind: LearningChainEntry["kind"]; key: string } | undefined {
  if (typeof origin !== "string") return undefined;
  const gate = ciLearningGateOf(origin);
  if (gate !== undefined) return { class: `ci:${gate}`, kind: "ci", key: gate };
  // The cadence's hand-fix origin appends a draft count to the stable cause@path key.
  const handFix = /^ci-learning:hand-fix:(.+@.+?)(?:#\d+)?$/.exec(origin);
  if (handFix) return { class: `hand-fix:${handFix[1]}`, kind: "hand-fix", key: handFix[1]! };
  const review = /^review-finding:([0-9a-f]{64})$/.exec(origin);
  return review ? { class: `review:${review[1]}`, kind: "review", key: review[1]! } : undefined;
}

const prRef = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

/** Whether the PR opened after the lesson merged, in the same repository and outside its implementation PRs. */
function opensAfterMerge(pull: LearningChainPull, merge: LearningChainPull, taskIds: ReadonlySet<string>): boolean {
  if (pull.repo.toLowerCase() !== merge.repo.toLowerCase() || pull.createdAt === null) return false;
  const opened = Date.parse(pull.createdAt);
  return Number.isFinite(opened) && opened > Date.parse(merge.mergedAt!) && !pull.trailerTaskIds.some((id) => taskIds.has(id));
}

export function deriveLearningChain(input: LearningChainInput): LearningChainReport {
  // Two sources over one repository hand in its pulls twice; one PR is one exposure.
  const pullsByRef = new Map(input.pulls.map((pull) => [prRef(pull.repo, pull.number), pull]));
  const pulls = [...pullsByRef.values()];
  // Where each class was raised, and, per review class, the (task, PR) pairs that raised it. A finding is attributed to
  // the task its own row names, the task in force WHEN it was recorded, never to a task the PR was assigned later:
  // `rmd review` resolves the task on each run, so one PR's rows can name different tasks over its life.
  const raisedOn = new Map<string, Set<string>>();
  const observedOn = new Map<string, Set<string>>();
  const raisedByTask = new Map<string, { taskId: string; ref: string }[]>();
  const reviewKeys = new Set<string>();
  const recordOn = (index: Map<string, Set<string>>, cls: string, ref: string) => {
    const refs = index.get(cls);
    if (refs) refs.add(ref); else index.set(cls, new Set([ref]));
  };
  for (const row of input.rows) {
    if (row.prNumber === null) continue;
    const ref = prRef(row.repo, row.prNumber);
    for (const cls of row.observedClasses ?? []) recordOn(observedOn, cls, ref);
    for (const check of row.ciFailureChecks ?? []) recordOn(raisedOn, `ci:${check}`, ref);
    if (row.handFixClassKey) recordOn(raisedOn, `hand-fix:${row.handFixClassKey}`, ref);
    if (row.step !== "review.finding" || !row.findingClassKey) continue;
    recordOn(raisedOn, `review:${row.findingClassKey}`, ref);
    reviewKeys.add(row.findingClassKey);
    const headRef = pullsByRef.get(ref)?.headRef ?? "";
    const taskId = row.taskId;
    // A generated review key is recognizable from the ledger even if the PR cache is empty.
    if (taskId !== null && taskId !== PR_PENDING_PLACEHOLDER.taskId && !usesUntaskedReviewMetadata(taskId, headRef)
      && !usesUntaskedReviewMetadata(taskId, `run-${taskId}-0`)) {
      const raisings = raisedByTask.get(row.findingClassKey);
      if (raisings) raisings.push({ taskId, ref }); else raisedByTask.set(row.findingClassKey, [{ taskId, ref }]);
    }
  }

  const chains: LearningChainEntry[] = [];
  const lessonedReviewKeys = new Set<string>();
  const firstMergeByTask = new Map<string, LearningChainPull>();
  const merges = pulls.filter((pull) => pull.mergedAt !== null && Number.isFinite(Date.parse(pull.mergedAt)))
    .sort((a, b) => Date.parse(a.mergedAt!) - Date.parse(b.mergedAt!) || prRef(a.repo, a.number).localeCompare(prRef(b.repo, b.number)));
  for (const pull of merges) for (const id of pull.trailerTaskIds) {
    if (!firstMergeByTask.has(id)) firstMergeByTask.set(id, pull);
  }
  // Several filed tasks can name the same origin. Prefer the first implemented task,
  // and choose by task ID for the origin's row if the merge facts tie or are absent.
  const origins = new Map<string, { task: LearningChainTask; taskIds: Set<string>; lesson: NonNullable<ReturnType<typeof lessonClassOf>>;
    merge: LearningChainPull | undefined; mergeTime: number }>();
  for (const task of input.tasks ?? []) {
    const origin = task.origin ?? "";
    const lesson = lessonClassOf(origin);
    if (!lesson) continue;
    const merge = firstMergeByTask.get(task.id);
    const mergeTime = merge === undefined ? Infinity : Date.parse(merge.mergedAt!);
    const prior = origins.get(origin);
    const taskIds = prior?.taskIds ?? new Set<string>();
    taskIds.add(task.id);
    if (prior === undefined || mergeTime < prior.mergeTime || (mergeTime === prior.mergeTime && task.id.localeCompare(prior.task.id) < 0)) {
      origins.set(origin, { task, taskIds, lesson, merge, mergeTime });
    }
  }
  for (const [origin, { task, taskIds, lesson, merge }] of origins) {
    if (lesson.kind === "review") lessonedReviewKeys.add(lesson.key);
    const evidencePrs = lesson.kind === "ci" && task.ci_learning_prs ? { evidencePrs: [...task.ci_learning_prs] } : {};
    const base = { class: lesson.class, kind: lesson.kind, taskId: task.id, origin };
    if (merge === undefined) {
      chains.push({ ...base, verdict: "unmeasurable", evidence: { reason: "task-not-merged", exposedPrs: 0, recurredPrs: [], ...evidencePrs } });
      continue;
    }
    // Exposure is an OBSERVATION, never a PR's mere existence: a complete ledger read a class-relevant outcome on it,
    // or the class itself was raised there (a recurrence is evidence even from a partial read).
    const observed = observedOn.get(lesson.kind === "review" ? "review" : lesson.class);
    const raised = raisedOn.get(lesson.class) ?? new Set<string>();
    const exposed = pulls.filter((pull) => opensAfterMerge(pull, merge, taskIds)
      && (observed?.has(prRef(pull.repo, pull.number)) || raised.has(prRef(pull.repo, pull.number))));
    const recurredPrs = exposed.filter((pull) => raised.has(prRef(pull.repo, pull.number)))
      .sort((a, b) => a.number - b.number).map((pull) => `${pull.repo}#${pull.number}`);
    const verdict: LearningChainVerdict = recurredPrs.length > 0 ? "recurred" : exposed.length > 0 ? "held" : "unmeasurable";
    const anyLaterPr = pulls.some((pull) => opensAfterMerge(pull, merge, taskIds));
    chains.push({ ...base, mergedAt: merge.mergedAt!, mergedPr: `${merge.repo}#${merge.number}`, verdict,
      evidence: { ...(verdict === "unmeasurable" ? { reason: anyLaterPr ? "no-observed-class-exposure" as const
        : "no-pr-opened-after-merge" as const } : {}),
        exposedPrs: exposed.length, recurredPrs, ...evidencePrs } });
  }
  chains.sort((a, b) => a.class.localeCompare(b.class) || a.taskId.localeCompare(b.taskId));

  const unlessoned = input.tasks === undefined || input.catalogComplete === false ? null : [...reviewKeys].filter((key) => {
    if (lessonedReviewKeys.has(key)) return false;
    // Recurrence across tasks: two raisings of the class by different tasks on different PRs. One PR re-tasked
    // mid-life is one piece of work, not two tasks recurring.
    const raisings = raisedByTask.get(key) ?? [];
    return raisings.some((a) => raisings.some((b) => a.taskId !== b.taskId && a.ref !== b.ref));
  }).length;
  const verdicts: Record<LearningChainVerdict, number> = { held: 0, recurred: 0, unmeasurable: 0 };
  for (const chain of chains) verdicts[chain.verdict] += 1;
  return { basis: "task-merge-window", lessonsSupplied: input.tasks !== undefined, chains,
    reviewClassesSeen: reviewKeys.size, unlessonedRecurringReviewClasses: unlessoned, verdicts };
}
