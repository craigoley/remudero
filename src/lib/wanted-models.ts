/**
 * lib/wanted-models.ts: the daily watch says once when a model a task waits for reaches our Azure account.
 *
 * Some models are open to approved accounts only, so a task that needs one waits for a vendor's yes that arrives with no
 * event. The daily catalog read (model-availability.ts) already lists what the account can use, with a key the daemon
 * already holds. This module compares that list with the models we wait for.
 *
 * THE LIST IS PRIVATE. This repository is public, and that we wait for a model can itself be private. The names live in
 * `plan/wanted-models.yaml` in the private plan repository this host names. No row, alert or error here carries a model name:
 * each names the task that waits.
 *
 * A SILENT CATALOG IS NOT A NO. Each entry names a control: a model of the same vendor the account is known to list. While
 * the control is absent, or part of the catalog could not be read, an absent model is `unknown`, never `not-listed`.
 */
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { systemClock, type Clock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { ghTextAsync } from "./github-transport.js";
import { planDestinationRepository } from "./plan-destination.js";

export const WANTED_MODELS_FILE = "plan/wanted-models.yaml";
export const WANTED_MODEL_STATE_FILENAME = "wanted-model-watch.json";
/** How a ledger row names this list, beside the `cash`, `codex` and `claude-docs` sources. */
export const WANTED_MODELS_SOURCE = "wanted-models";

export interface WantedModel {
  /** The task that waits for the model. */
  task: string;
  model: string;
  control: string;
}
export type WantedModelState = "listed" | "not-listed" | "unknown";

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const TASK_ID = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/;

/** The wanted list. A wrong entry refuses the whole list, by its position only. */
export function parseWantedModels(text: string): WantedModel[] {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    // The parser's message quotes the file, and the file is private.
    throw new Error("the wanted model list is not valid YAML");
  }
  const rows = (raw as { wanted?: unknown } | null)?.wanted;
  if (!Array.isArray(rows)) throw new Error("the wanted model list has no `wanted` list");
  return rows.map((row: Partial<WantedModel> | null, i) => {
    const { task, model, control } = row ?? {};
    if (typeof task !== "string" || !TASK_ID.test(task) || typeof model !== "string" || !MODEL_ID.test(model) ||
      typeof control !== "string" || !MODEL_ID.test(control) || names(control, model) || names(model, control)) {
      throw new Error(`entry ${i + 1} of the wanted model list needs a task id, a model and a different control model`);
    }
    return { task, model, control };
  });
}

/** Whether a catalog id is `model` itself, in any letter case, with or without a date or version after it. */
function names(id: string, model: string): boolean {
  const [a, b] = [id.toLowerCase(), model.toLowerCase()];
  return a === b || (a.startsWith(`${b}-`) && /^\d[\d.-]*$/.test(a.slice(b.length + 1)));
}

export function wantedModelState(wanted: WantedModel, catalog: { models: readonly string[]; complete: boolean }): WantedModelState {
  if (catalog.models.some((id) => names(id, wanted.model))) return "listed";
  return catalog.complete && catalog.models.some((id) => names(id, wanted.control)) ? "not-listed" : "unknown";
}

/** The list at the private plan repository's default branch, or undefined on a host that names no such repository. */
export async function readWantedModels(stateDir: string, readFile: (repository: string) => Promise<string> = readWantedFile): Promise<WantedModel[] | undefined> {
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome === "off") return undefined;
  if (destination.outcome === "unreadable") throw new Error("the private plan repository's host file is unreadable");
  let text: string;
  try {
    text = await readFile(`${destination.owner}/${destination.repo}`);
  } catch {
    // GitHub's message names the private repository, so only the fact is kept; the next daily pass reads again.
    throw new Error("the wanted model list could not be read from the private plan repository");
  }
  return parseWantedModels(text);
}

const readWantedFile = (repository: string): Promise<string> =>
  ghTextAsync(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${repository}/contents/${WANTED_MODELS_FILE}`], { timeout: 10_000, maxBuffer: 131_072 });

/** The entries already announced, as `<task> <model>`. A missing or torn file is no history: the next delivery writes it again. */
function readAnnounced(path: string): Set<string> {
  try {
    const value = (JSON.parse(readFileSync(path, "utf8")) as { announced?: unknown }).announced;
    return new Set(Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : []);
  } catch {
    // deliberate: see above.
    return new Set();
  }
}

const NEXT_STEP: Record<WantedModelState, string> = {
  listed: "deploy the model the task waits for, then release the task",
  "not-listed": "wait for the vendor",
  unknown: "the account's list does not show the control model, so it cannot answer",
};

export interface WantedModelWatchOptions {
  catalog: { models: readonly string[]; complete: boolean };
  statePath: string;
  readWanted: () => Promise<WantedModel[] | undefined>;
  ledger: (row: { step: string; [key: string]: unknown }) => void;
  /** Tell a person once that the model `task` waits for can be used; null means it was not delivered and is raised again. */
  alert?: (task: string) => string | null | Promise<string | null>;
  clock?: Clock;
}

/** One daily pass. A failure is a ledger row and never stops the catalog read that called it. */
export async function watchWantedModels(opts: WantedModelWatchOptions): Promise<void> {
  try {
    const wanted = await opts.readWanted();
    if (wanted === undefined) return;
    const announced = readAnnounced(opts.statePath);
    for (const entry of wanted) {
      const state = wantedModelState(entry, opts.catalog);
      opts.ledger({ step: "model.successor.read", sources: [WANTED_MODELS_SOURCE], waiting_task: entry.task, state, next_step: NEXT_STEP[state] });
      const key = `${entry.task} ${entry.model.toLowerCase()}`;
      if (state !== "listed" || announced.has(key) || !opts.alert) continue;
      const issueUrl = await opts.alert(entry.task);
      if (issueUrl === null) continue;
      announced.add(key);
      writeAtomic(opts.statePath, JSON.stringify({ announced: [...announced].sort(), updatedAt: (opts.clock ?? systemClock).iso() }, null, 2) + "\n", { mode: 0o600 });
      opts.ledger({ step: "model.successor.alerted", sources: [WANTED_MODELS_SOURCE], waiting_task: entry.task, state, issue_url: issueUrl });
    }
  } catch (error) {
    opts.ledger({ step: "model.successor.refused", source: WANTED_MODELS_SOURCE, reason: String((error as Error)?.message ?? error) });
  }
}
