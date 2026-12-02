import { planDestinationRepository, type PlanDestinationRepositoryRead } from "./plan-destination.js";
import { readOpsCatalogSnapshotAsync } from "./ops-catalog-source.js";
import type { Plan, Task } from "./plan.js";
import { findTaskInCatalogs, type TaskLookupOptions, type TaskLookupResult } from "./task-lookup.js";

/** W1-T10925's public resolution: the plan root (cwd's, or the instance target's) whose plan holds the id.
 *  Declared structurally: even a type import of the argv-reading repo location module is refused in src/lib.
 *  The typecheck of run-task.ts's verbTaskPlan against this type catches drift. */
export type PublicVerbPlan =
  | {
      ok: true;
      root: string;
      via: "repo-root" | "cwd" | "target";
      target?: { owner: string; repo: string; isSelf: boolean; checkoutRoot: string };
      plan: Plan;
      planPath: string;
    }
  | { ok: false; searched: string[]; error: string };

/** The task a per-task operator verb acts on, its catalog, and the owner/repo the verb writes to.
 *  `owner` undefined means the caller's default owner, as before. */
export type VerbTaskResolution =
  | (Extract<PublicVerbPlan, { ok: true }> & { catalog: "public"; task: Task; repo: string; owner?: string })
  | { ok: true; catalog: "ops"; task: Task; repo: string; owner?: string; target?: undefined }
  | { ok: false; error: string };

/**
 * W1-T14828: `rmd release` and `rmd correct` found their task with the public plan alone, so an id
 * only the ops catalog holds (every task filed since 11-17) was refused as unknown. A public hit resolves exactly as
 * before and never opens the ops catalog; only a public miss asks the two-catalog lookup. A miss names both catalogs.
 * `publicPlan` is the verb's public resolution exactly as before (run-task.ts's verbTaskPlan); `stateDir` is
 * `<config.root>/state`, `undefined` with no instance config, read only on a public miss; `lookup` is the two-catalog
 * lookup rmd approve uses; `destination` names the ops catalog's repository, whose owner the verb writes under.
 */
export async function resolveVerbTask(
  taskId: string,
  publicPlan: (taskId: string) => PublicVerbPlan,
  stateDir: () => string | undefined,
  lookup: (taskId: string, sources: TaskLookupOptions & Pick<Plan, "byId">) => Promise<TaskLookupResult> = findTaskInCatalogs,
  destination: (stateDir: string | undefined) => PlanDestinationRepositoryRead = planDestinationRepository,
): Promise<VerbTaskResolution> {
  const located = publicPlan(taskId);
  if (located.ok) {
    const task = located.plan.byId.get(taskId)!;
    return { ...located, catalog: "public", task, repo: task.repo, owner: located.target?.owner };
  }
  let dir: string | undefined;
  try {
    dir = stateDir();
  } catch (e) {
    return { ok: false, error: `${located.error}; ops catalog unreadable (instance config: ${(e as Error).message})` };
  }
  const found = await lookup(taskId, { stateDir: dir, byId: new Map() });
  if (found.outcome === "unreadable") return { ok: false, error: `${located.error}; ops catalog unreadable (${found.reason})` };
  const named = destination(dir);
  // A host with no ops catalog misses exactly as before; one with a catalog says it was searched too.
  if (found.outcome === "absent") {
    return { ok: false, error: named.outcome === "off" ? located.error : `${located.error}; not in the ops catalog either` };
  }
  // The public plan already missed and the lookup's public map is empty, so a hit is the ops catalog's.
  return {
    ok: true, catalog: "ops", task: found.task, repo: found.task.repo,
    owner: named.outcome === "named" ? named.owner : undefined,
  };
}

async function readVerbOpsPlan(repository: string, stateDir: string): Promise<Plan | undefined> {
  const snapshot = await readOpsCatalogSnapshotAsync({ repository }, undefined, { stateDir });
  return snapshot.outcome === "ok" ? snapshot.plan : undefined;
}

/** List the public tasks followed by records found only in the current ops catalog. */
export async function catalogTasksForVerb({ plan, stateDir, readOpsPlan = readVerbOpsPlan }: {
  plan: Plan;
  stateDir: string;
  readOpsPlan?: typeof readVerbOpsPlan;
}): Promise<readonly Task[]> {
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome !== "named") return plan.tasks;
  const ops = await readOpsPlan(`${destination.owner}/${destination.repo}`, stateDir);
  return ops === undefined ? plan.tasks : [...plan.tasks, ...ops.tasks.filter(task => !plan.byId.has(task.id))];
}
