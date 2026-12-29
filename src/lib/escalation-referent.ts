import { readOpsCatalogSnapshotAsync, type OpsCatalogSnapshot } from "./ops-catalog-source.js";
import { planDestinationRepository } from "./plan-destination.js";
import type { Plan } from "./plan.js";
import { composeSecondaryPlan } from "./task-lookup.js";

export function readEscalationOpsSnapshot(stateDir: string): Promise<OpsCatalogSnapshot> | undefined {
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome !== "named") return undefined;
  return readOpsCatalogSnapshotAsync({ repository: `${destination.owner}/${destination.repo}` }, undefined, { stateDir });
}

export function catalogReferentPlan(publicPlan: Plan, opsSnapshot: Pick<OpsCatalogSnapshot, "outcome" | "plan"> | undefined): Plan {
  if (opsSnapshot?.outcome !== "ok" || opsSnapshot.plan === undefined) return publicPlan;
  const composition = composeSecondaryPlan(publicPlan, opsSnapshot.plan);
  if (composition.outcome !== "ok" || composition.secondaryIds.size === 0) return publicPlan;

  // Use the dispatch graph to admit ops tasks. Existing public records stay referents even
  // when a duplicate or an in-progress move holds their ids out of dispatch.
  const tasks = [...publicPlan.tasks, ...composition.plan.tasks.filter(task => composition.secondaryIds.has(task.id))];
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
}
