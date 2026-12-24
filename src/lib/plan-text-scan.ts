/**
 * W1-T18554 — QUESTIONS ABOUT A WHOLE PLAN THAT NEED ONLY A FEW OF ITS TASKS PARSED. An approval parsed all ~4,000 records of
 * the private plan twice: once for their ids, once for the `files:` of the tasks it had just written. The parsed plan then
 * stayed in the process while the new task's proofs ran. The text answers both, and only records that can matter are parsed.
 */
import { join, dirname } from "node:path";
import { listShardFiles, parseTasksFromYaml, readWholeFile, type Task } from "./plan.js";

const RECORD_START = /^- /gm;
const RECORD_ID = /^- id: ["']?([A-Z][A-Z0-9]*-T[0-9]+[A-Za-z]?)["']?[ \t]*\r?$/gm;

/** The task ids one plan file declares. Every record this repository writes opens with a bare `- id:` line; a file with
 *  any other shape, or none, goes to the plan parser, which refuses what it cannot read. */
export function planTextTaskIds(text: string, sourceLabel: string): string[] {
  const ids = [...text.matchAll(RECORD_ID)].map((match) => match[1]!);
  if (ids.length > 0 && ids.length === [...text.matchAll(RECORD_START)].length) return ids;
  return parseTasksFromYaml(text, sourceLabel, undefined, {}, "preserve-external").map((task) => task.id);
}

/** The tasks of the plan at `planPath` whose file holds one of `needles`, and how many tasks the plan has. A task that
 *  names a needle in any field is always among them; a neighbour in the same file can be too. */
export function planTasksNaming(planPath: string, needles: readonly string[]): { tasks: Task[]; total: number } {
  const shardDir = join(dirname(planPath), "tasks.d");
  const tasks: Task[] = [];
  let total = 0;
  for (const path of [planPath, ...listShardFiles(shardDir).map((name) => join(shardDir, name))]) {
    const text = readWholeFile(path);
    total += planTextTaskIds(text, path).length;
    if (needles.some((needle) => text.includes(needle))) tasks.push(...parseTasksFromYaml(text, path, undefined, {}, "preserve-external"));
  }
  return { tasks, total };
}
