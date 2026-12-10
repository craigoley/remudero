import type { OpsCatalogSnapshot } from "./ops-catalog-source.js";
import type { Plan } from "./plan.js";

/**
 * W1-T14833: every `origin:` either catalog already holds, so a finding filed in the ops catalog
 * is not filed again by a garden or by the retro follow-up filing. The public plan's origins are
 * always present; the ops snapshot adds its own only when it was read (`outcome: "ok"` with a
 * plan). An absent, refused or unreadable snapshot yields the public origins alone, as before.
 */
export function catalogOrigins(
  publicPlan: Pick<Plan, "tasks">,
  opsSnapshot: OpsCatalogSnapshot | undefined,
): Set<string> {
  const origins = new Set<string>();
  const add = (tasks: readonly { origin?: unknown }[]): void => {
    for (const task of tasks) if (typeof task.origin === "string" && task.origin.length > 0) origins.add(task.origin);
  };
  add(publicPlan.tasks);
  if (opsSnapshot?.outcome === "ok" && opsSnapshot.plan !== undefined) add(opsSnapshot.plan.tasks);
  return origins;
}
