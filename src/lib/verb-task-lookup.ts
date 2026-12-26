import { readOpsCatalogSnapshotAsync } from "./ops-catalog-source.js";
import { planDestinationRepository, type PlanDestinationRepositoryRead } from "./plan-destination.js";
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

/** A caller's own whole-catalog read (rmd inbox's `readInboxCatalog`): its ok plan is the ops listing's source. */
export type VerbCatalogRead = (readPublic: () => Plan) => Promise<{ outcome: string; plan?: Plan; opsPlan?: Plan; reason?: string } | undefined>;

/** W1-T15970: the reasons a whole-catalog read refuses after reading the ops catalog fine. The listing never validated
 *  these (a duplicate id keeps the public task), so the one shared read must not drop the ops tasks it already read. */
const COMPOSITION_REFUSALS: ReadonlySet<string> = new Set(["duplicate_task_id", "invalid_cross_catalog_dependency"]);

/** List records for operator verbs in public-first order, even during a catalog move.
 *  `readCatalog`, when given, is the one ops read the listing uses, so a verb never opens a second transport.
 *  `composedRead` marks a `readCatalog` that validates the two catalogs together: only when it refuses the
 *  composition itself does the listing read the ops catalog as it did without one. */
export async function catalogTasksForVerb(publicPlan: Plan,
  sources: TaskLookupOptions & { readCatalog?: VerbCatalogRead; composedRead?: boolean }): Promise<Task[]> {
  if (sources.readCatalog !== undefined) {
    const context = await sources.readCatalog(() => publicPlan);
    const refused = sources.composedRead === true && context?.outcome === "unreadable" && COMPOSITION_REFUSALS.has(context.reason ?? "");
    if (refused && context?.opsPlan !== undefined) {
      return [...publicPlan.tasks, ...context.opsPlan.tasks.filter(task => !publicPlan.byId.has(task.id))];
    }
    if (!refused) {
      const ops = context?.outcome === "ok" ? context.plan?.tasks ?? [] : [];
      return [...publicPlan.tasks, ...ops.filter(task => !publicPlan.byId.has(task.id))];
    }
  }
  const destination = planDestinationRepository(sources.stateDir);
  if (destination.outcome !== "named") return publicPlan.tasks;
  const snapshot = sources.opsSnapshot ?? await readOpsCatalogSnapshotAsync(
    { repository: `${destination.owner}/${destination.repo}` }, sources.api, sources.opsRead,
  );
  if (snapshot.outcome !== "ok" || snapshot.plan === undefined) return publicPlan.tasks;
  return [...publicPlan.tasks, ...snapshot.plan.tasks.filter(task => !publicPlan.byId.has(task.id))];
}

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
