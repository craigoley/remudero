/**
 * Where the daily learning rung files its lessons on a host whose new tasks go to a private plan. The public plan
 * refuses every new task record, so a lesson filed there never lands, and its queued draft keeps the check it is
 * about from ever being drafted again.
 */
import { join } from "node:path";
import { readMergedCiLessonsAsync, type FiledCiLessonsRead } from "./ci-lesson-recurrence.js";
import { ciLearningShardRelDir, ciLearningShardRelPath, landingIdentity, landingRepositoryFromCheckoutAsync, stagedTaskFileOrigins, type CiLearningFiledShard,
  type CiLearningFilingResult, type CiLearningShardDraft, type TaskFileInput } from "./feedback-landing.js";
import { landOpsPlanTaskFiles, type ProductionPlanGardenOpsOptions } from "./plan-gardener.js";
import { planDestinationRepository, type PlanDestinationRepository } from "./plan-destination.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/** What the shared landing needs, and the ids the records are filed under. */
export type CiLearningDestinationFiling = Pick<ProductionPlanGardenOpsOptions, "stateRoot" | "repoRoot" | "log"> & {
  /** Reserve a task id for the branch that will carry the record. */
  mintTaskId: (filingBranch: string) => Promise<string>;
  /** Give back the id of a record the landing did not take. */
  releaseTaskId: (taskId: string, reason: string) => Promise<unknown>;
  /** `ciLearningShardYaml` and `ciLearningRecordVerdict` of measurement-cadence.ts, handed in as the public landing has them:
   *  importing them would add this file to the ring of modules that import each other. */
  renderShard: (draft: CiLearningShardDraft, taskId: string) => string;
  recordVerdict: (contents: string, label: string) => { ok: boolean; reason: string };
  /** The shared landing of task files, replaceable so a test lands nothing. */
  land?: typeof landOpsPlanTaskFiles;
};

/** The repository this host names for new tasks; undefined when they stay in the public plan. */
export function ciLearningDestination(stateRoot: string): PlanDestinationRepository | undefined {
  const named = planDestinationRepository(join(stateRoot, "state"));
  if (named.outcome === "unreadable") throw new Error(`no lesson can be filed: ${named.reason}`);
  return named.outcome === "named" && named.kinds.includes("task") ? named : undefined;
}

/** The findings that wait in the shared task-file queue, which no catalog holds yet. */
export const ciLearningStagedOrigins = (stateRoot: string): string[] => stagedTaskFileOrigins(stateRoot).map((staged) => staged.origin);

/** The lessons both plans hold, so one filed in the private plan can be judged and reopened. Either plan unread leaves the whole read unknown. */
export async function withDestinationLessons(lessons: FiledCiLessonsRead, at: PlanDestinationRepository): Promise<FiledCiLessonsRead> {
  if (lessons.status === "unreadable") return lessons;
  const filed = await readMergedCiLessonsAsync(at.checkoutDir);
  if (filed.status === "unreadable") return filed;
  return { status: "measured", lessons: [...new Map([...lessons.lessons, ...filed.lessons].map((l) => [l.findingId, l])).values()] };
}

/** File each draft in the private plan. A draft counts as filed once the shared landing holds it; every other draft is refused with the reason. */
export async function fileCiLearningInDestination(
  drafts: readonly CiLearningShardDraft[], at: PlanDestinationRepository, planOrigins: readonly string[], deps: CiLearningDestinationFiling,
): Promise<CiLearningFilingResult> {
  const identity = landingIdentity({ family: "task-files", targetRepository: { owner: at.owner, repo: at.repo },
    sourceRepository: await landingRepositoryFromCheckoutAsync(deps.repoRoot) });
  const shardDir = ciLearningShardRelDir(at.checkoutDir);
  const held = new Set([...planOrigins, ...ciLearningStagedOrigins(deps.stateRoot)]);
  const skipped: string[] = [];
  const refused: CiLearningFilingResult["refused"] = [];
  const offered: CiLearningFiledShard[] = [];
  const inputs: TaskFileInput[] = [];
  for (const draft of drafts) {
    const { findingId } = draft;
    if (held.has(findingId)) {
      skipped.push(findingId);
      continue;
    }
    // Checked under the path it will have, as the plan's own checks read it, and before an id is spent on it.
    const verdict = deps.recordVerdict(deps.renderShard(draft, "W1-T0"), ciLearningShardRelPath(draft, "W1-T0", shardDir));
    if (!verdict.ok) {
      refused.push({ findingId, reason: verdict.reason });
      continue;
    }
    const taskId = await deps.mintTaskId(identity.branch);
    const relPath = ciLearningShardRelPath(draft, taskId, shardDir);
    inputs.push({ relPath, content: deps.renderShard(draft, taskId), newFile: true,
      claim: `the lesson for ${findingId} is filed as ${taskId}`, proof: `grep: id: ${taskId} in ${relPath}` });
    offered.push({ relPath, taskId, findingId });
    held.add(findingId);
  }
  if (inputs.length === 0) return { filed: [], skipped, refused };
  const pin = (await hostWorktreeGitAsync(at.checkoutDir, ["rev-parse", "refs/remotes/origin/main"])).trim();
  const landing = await (deps.land ?? landOpsPlanTaskFiles)({ repoRoot: deps.repoRoot, stateRoot: deps.stateRoot, log: deps.log, identity }, at, inputs, pin);
  const kept = new Set([...landing.landed, ...landing.waiting]);
  const reasons = new Map([...landing.refused, ...landing.setAside].map((r) => [r.path, r.reason]));
  for (const lost of offered.filter((o) => !kept.has(o.relPath))) {
    const reason = reasons.get(lost.relPath) ?? landing.error ?? "the landing did not say what became of it";
    refused.push({ findingId: lost.findingId, reason });
    await deps.releaseTaskId(lost.taskId, reason);
  }
  return { filed: offered.filter((o) => kept.has(o.relPath)), skipped, refused, ...(landing.error ? { error: landing.error } : {}) };
}
