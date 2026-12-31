/**
 * Task-record delivery for worker prompts. A public record present in the worker's tree
 * gets a pointer. The dispatcher supplies the selected task's contract for an absent public
 * record (W1-T16181) or a private ops-catalog record (W1-T14795).
 */
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { visibleCriteria, type AcceptanceCriterion, type Task } from "./plan.js";
import { citation } from "./provenance.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { catalogTaskContract, isOpsCatalogSourceLabel, type CatalogTaskContract, type TaskLookupResult } from "./task-lookup.js";

export function taskRecordInBase(
  worktreePath: string | undefined,
  recordPath: string | undefined,
  recordExists: (path: string) => boolean = existsSync,
): "present" | "absent" {
  if (!worktreePath || !recordPath) return "absent";
  const candidate = resolve(worktreePath, recordPath);
  const rel = relative(worktreePath, candidate);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return "absent";
  return recordExists(candidate) ? "present" : "absent";
}

/** {@link CatalogTaskContract} plus the record fields an implement worker needs and review does not. */
export type TaskRecordContract = CatalogTaskContract & {
  taskTitle: string;
  taskFalsifier?: string;
  /** Kept off {@link CatalogTaskContract}: a review never judges by it. */
  taskRationale?: string;
  absentInWorktree?: true;
  pointerUnopenable?: true;
};

export const TASK_RECORD_ABSENT_STEP = "task_record.absent";
export type TaskRecordAbsentResolver = "worker-plan-lookup" | "worker-anchor";

export function taskRecordAbsentFields(
  taskId: string,
  contract: TaskRecordContract | undefined,
  workerRecordPath: string | undefined,
): { task_id: string; resolver: TaskRecordAbsentResolver } | undefined {
  if (contract?.absentInWorktree !== true) return undefined;
  return { task_id: taskId, resolver: workerRecordPath === undefined ? "worker-plan-lookup" : "worker-anchor" };
}

/** The inline contract for an ops-catalog hit; `undefined` (keep the pointer) for every other lookup. */
export function opsTaskRecordContract(lookup: TaskLookupResult): TaskRecordContract | undefined {
  if (lookup.outcome !== "found" || lookup.catalog !== "ops") return undefined;
  return {
    ...catalogTaskContract(lookup), taskTitle: lookup.task.title, taskFalsifier: lookup.task.falsifier,
    taskRationale: visibleRationale(lookup.task),
  };
}

/** The rationale may restate a holdout criterion, so a task that has one keeps its rationale from the worker. */
function visibleRationale(task: Task): string | undefined {
  const criteria = task.acceptance ?? [];
  return visibleCriteria(criteria).length === criteria.length ? task.rationale : undefined;
}

/** Decide transport from a worker-checked path and the task the dispatcher already loaded. */
export function taskRecordContractForWorker(
  task: Task,
  recordPath: string | undefined,
  opsContract: TaskRecordContract | undefined,
): TaskRecordContract | undefined {
  if (opsContract) return opsContract;
  if (recordPath) return undefined;
  return { ...absentPublicTaskRecordContract(task), pointerUnopenable: true };
}

export function absentPublicTaskRecordContract(task: Task): TaskRecordContract {
  return {
    ...catalogTaskContract({ outcome: "found", catalog: "public", task }),
    taskTitle: task.title,
    taskFalsifier: task.falsifier,
    taskRationale: visibleRationale(task),
    criteria: visibleCriteria(task.acceptance ?? []),
    absentInWorktree: true,
  };
}

export interface TaskRecordContextInput {
  taskId: string;
  recordPath: string | undefined;
  /** Raw lookup result, before the path is checked against the worker's tree. */
  recordAbsent?: boolean;
  criteria?: ReadonlyArray<AcceptanceCriterion>;
  contract?: TaskRecordContract;
}

/** Which form {@link renderTaskRecordContext} delivers for this contract (the `prompt.linted` row's `record_delivery`). */
export function taskRecordDelivery(contract: TaskRecordContract | undefined): "pointer" | "inline" {
  return contract?.taskCatalog === "ops" || contract?.absentInWorktree || contract?.pointerUnopenable ? "inline" : "pointer";
}

export function renderTaskRecordContext({ taskId, recordPath, recordAbsent, criteria, contract }: TaskRecordContextInput): string {
  if (contract !== undefined && taskRecordDelivery(contract) === "inline") return inlineContract(taskId, contract);
  if (isOpsCatalogSourceLabel(recordPath)) {
    return `- TASK ${taskId}'S OWN RECORD lives in the ops catalog and was not readable in this worktree. ` +
      `Report the gap; do not search for a checkout path. ${citation(`plan#${taskId}`)}` +
      renderCriteria(criteria ?? [], "Acceptance criteria, as dispatched");
  }
  if (recordPath === undefined && recordAbsent === false) return "";
  if (recordPath === undefined && recordAbsent === true) {
    return `- TASK ${taskId}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH. ` +
      "This prompt carries no design or acceptance criteria from the record. " +
      `Public records live under ${SHARD_DIRECTORY} in this worktree. ` +
      "Ops records live in the private ops catalog outside this worktree. " +
      `Do not invent criteria. Report the absence. ${citation(`plan#${taskId}`)}`;
  }
  if (!recordPath) return criteria === undefined ? renderAbsentTaskRecordContext(taskId) : unlocatedRecord(taskId, criteria);
  return (
    `- YOUR TASK'S OWN RECORD IS AT ${recordPath} — READ IT FIRST. It carries the design, ` +
    "rationale and acceptance criteria that recon would otherwise have relayed, and nothing " +
    `else in this prompt contains them. ${citation(`plan#${taskId}`)}` +
    renderCriteria(criteria ?? [], "Acceptance criteria, verbatim from that record")
  );
}

function renderCriteria(criteria: ReadonlyArray<AcceptanceCriterion>, heading: string): string {
  const rendered = visibleCriteria([...criteria]).map((c, i) => `    (${String.fromCharCode(97 + i)}) ${c.claim}\n        proof: ${c.proof}`);
  return rendered.length ? `\n    ${heading}:\n${rendered.join("\n")}` : "";
}

// The two tree-relative record locations, named through the house layout (an empty root keeps them
// relative, and a reader that finds no override keeps this pure: no I/O, no absolute path).
const HOUSE_LAYOUT = resolveRepoLayout("", () => undefined);
const MONOLITH_LOCATION = HOUSE_LAYOUT.planMonolith;
const SHARD_DIRECTORY = `${HOUSE_LAYOUT.planDir}/tasks.d`;
const SHARD_LOCATION = `${SHARD_DIRECTORY}/<id>-<slug>.yaml`;

function absentRecordNotice(taskId: string): string {
  return `- TASK ${taskId}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH. The record is not in the worker's tree. ` +
    `Public task records live in ${MONOLITH_LOCATION} or ${SHARD_LOCATION} on origin/main.`;
}

export function renderAbsentTaskRecordContext(taskId: string, criteria: ReadonlyArray<AcceptanceCriterion> = []): string {
  return `${absentRecordNotice(taskId)} ${citation(`plan#${taskId}`)}` +
    renderCriteria(criteria, "Acceptance criteria, as dispatched");
}

// The original criteria-only form for callers without a worker-tree resolution result.
function unlocatedRecord(taskId: string, criteria: ReadonlyArray<AcceptanceCriterion>): string {
  return (
    `- TASK ${taskId}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH, so no design, rationale or ` +
    "acceptance criteria from it are in this prompt. Look for it inside your own worktree, in " +
    `${MONOLITH_LOCATION} or in ${SHARD_LOCATION}, and read it before you build. ` +
    `${citation(`plan#${taskId}`)}` +
    renderCriteria(criteria, "Acceptance criteria, as dispatched")
  );
}

// The provenance linter reads CONTEXT as blocks: a blank line or a bullet starts a new (uncited) claim
// and a heading ends CONTEXT. Every record text line is therefore carried behind a `| ` gutter, so the
// whole contract stays one claim under the citation on its first line.
function gutter(text: string, indent: string): string[] {
  return text.replace(/\n+$/, "").split("\n").map((line) => `${indent}| ${line}`.trimEnd());
}

function inlineContract(taskId: string, contract: TaskRecordContract): string {
  const header = contract.taskCatalog === "ops"
    ? "- YOUR TASK'S OWN CONTRACT, verbatim from its ops-catalog record (that record is not in your " +
      "worktree; nothing else in this prompt contains it)."
    : `${absentRecordNotice(taskId)} The task contract used for dispatch follows.`;
  const lines = [
    `${header} ${citation(`plan#${taskId}`)}`,
    "    Title:",
    ...gutter(contract.taskTitle, "      "),
    "    Files:",
    ...(contract.taskDeclaredFiles ?? []).map((file) => `      | ${file}`),
    "    Acceptance criteria:",
    ...contract.criteria.flatMap((c, i) => [
      `    (${String.fromCharCode(97 + i)}) ${c.claim.replace(/\n/g, " ")}`,
      `        proof: ${c.proof.replace(/\n/g, " ")}`,
    ]),
  ];
  const design = contract.taskNarrative?.design;
  if (typeof design === "string") lines.push("    Design:", ...gutter(design, "      "));
  const amendment = contract.taskNarrative?.amendment;
  if (typeof amendment === "string") lines.push("    Amendment:", ...gutter(amendment, "      "));
  if (contract.taskFalsifier !== undefined) lines.push("    Falsifier:", ...gutter(contract.taskFalsifier, "      "));
  if (typeof contract.taskRationale === "string") {
    lines.push(
      "    Rationale (why the task exists, with any instruction the design leaves out; the design and the criteria win over it):",
      ...gutter(contract.taskRationale, "      "),
    );
  }
  lines.push(
    `    Proof labels: a proof of the form \`grep: ${taskId} criterion N in <test>\` means the test ` +
      `proving criterion N must be titled "${taskId} criterion N: ...".`,
  );
  return lines.join("\n");
}
