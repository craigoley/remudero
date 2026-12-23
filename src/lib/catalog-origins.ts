import { parse } from "yaml";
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

type FiledRecord = { id?: unknown; origin?: unknown; status?: unknown; retirement?: unknown };

/** Whether a record still holds its cause. A merged or retired one does not, so a cause that returns is filed again. */
export function isOpenFiling(task: Pick<FiledRecord, "status" | "retirement">): boolean {
  return task.status !== "merged" && task.status !== "done" && task.retirement === undefined;
}

const recordsOf = (text: string): FiledRecord[] => {
  const records: unknown = parse(text);
  return Array.isArray(records) ? records : [];
};

/** A YAML writer folds a long value at a space or, in quotes, near column 80. This much of an origin stays on one line. */
const ORIGIN_SEARCH_CHARS = 60;

/**
 * W1-T17968: the open record on a plan repository's `origin/main` that already carries a cause the new task file `text`
 * names. OBSERVED 2026-12-22: 58 of 300 gardener filings repeated a cause, because each path had to remember to read
 * the ops catalog and some did not. Every filing passes this one read on its way to that catalog. `git` runs in its
 * checkout, whose `origin/main` each landing there fetches. What it cannot read throws, so nothing is filed on a guess.
 */
export async function openFilingOf(text: string, shardDir: string, git: (...args: string[]) => Promise<string>): Promise<{ origin: string; id: string } | undefined> {
  for (const { origin } of recordsOf(text)) {
    if (typeof origin !== "string") continue;
    const searchable = origin.slice(0, ORIGIN_SEARCH_CHARS).split(/[\s"'\\]/, 1)[0]!;
    if (searchable === "") continue;
    let hits: string;
    try {
      hits = await git("grep", "-l", "-F", "-e", searchable, "origin/main", "--", shardDir);
    } catch (error) {
      // git grep exits 1 for "no match"; any other failure is a search that did not run.
      if ((error as { code?: unknown }).code === 1) continue;
      throw error;
    }
    for (const hit of hits.split("\n").filter(Boolean)) {
      const holder = recordsOf(await git("show", hit)).find((task) => task.origin === origin && isOpenFiling(task));
      if (holder !== undefined) return { origin, id: String(holder.id) };
    }
  }
  return undefined;
}
