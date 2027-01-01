/**
 * W1-T20593: a counted trial in which the lab that wrote a handed draft is asked first to finish it.
 *
 * WHY: a handed draft is used only when the router picks the lab that wrote it (handed-start.ts). Balanced builds go to Codex, so a
 * draft that Claude wrote was left out nearly every time. The operator allowed this exception on 2027-01-01 for 15 tasks at most.
 *
 * INVARIANT the-trial-ends-by-itself: each task takes one numbered turn, a file that only one build can create. With no number left,
 * or after `until`, builds are routed as before. `tasks: 0` is off. A task keeps its turn when it is built again.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerProviderId } from "./config.js";
import type { ReadyStart } from "./handed-start.js";
import { PROMOTION_BARS_ROOT } from "./promotion-bars.js";
import { resolveRepoLayout } from "./repo-layout.js";

const DRAFT_TRIAL_FILE = "draft-trial.json";

export interface DraftTrial {
  /** Names the trial: a new id counts anew. */
  id: string;
  /** The one repository whose tasks take part. */
  repo: string;
  /** The most tasks that get a turn. */
  tasks: number;
  /** No task gets a turn from this time on. */
  until: string;
}

/** The running build's setting, or undefined when it has none. One that cannot be read as written is refused. */
export function readDraftTrial(root: string = PROMOTION_BARS_ROOT): DraftTrial | undefined {
  const path = join(resolveRepoLayout(root).stateDir, DRAFT_TRIAL_FILE);
  if (!existsSync(path)) return undefined;
  const { version, id, repo, tasks, until } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const refuse = (what: string): never => { throw new Error(`${DRAFT_TRIAL_FILE}: ${what}`); };
  if (version !== "draft-trial-v1") return refuse("version is not draft-trial-v1");
  if (typeof id !== "string" || !/^[a-z0-9-]+$/.test(id)) return refuse("id is not a plain name");
  if (typeof repo !== "string" || repo === "") return refuse("repo is missing");
  if (typeof tasks !== "number" || !Number.isInteger(tasks) || tasks < 0) return refuse("tasks is not a whole number");
  if (typeof until !== "string" || Number.isNaN(Date.parse(until))) return refuse("until is not a time");
  return { id, repo, tasks, until };
}

/** The provider to ask first for a build that finishes `start`, with the number of its turn. Undefined: route it as any build. */
export function takeDraftTurn(trial: DraftTrial | undefined, task: { id: string; repo: string }, start: ReadyStart, stateDir: string,
  nowMs: number): { trial: string; turn: number; provider: WorkerProviderId } | undefined {
  if (trial === undefined || trial.tasks === 0 || trial.repo !== task.repo || start.lab !== "anthropic" || nowMs >= Date.parse(trial.until)) return undefined;
  const dir = join(stateDir, "draft-trial", trial.id);
  mkdirSync(dir, { recursive: true });
  for (let turn = 1; turn <= trial.tasks; turn++) {
    const place = join(dir, String(turn));
    try {
      writeFileSync(place, task.id, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (readFileSync(place, "utf8") !== task.id) continue;
    }
    return { trial: trial.id, turn, provider: "claude" };
  }
  return undefined;
}
