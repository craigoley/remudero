/**
 * lib/model-adoption-gardener.ts: what a Claude release does next, with no person in the chain.
 *
 * The release watch (claude-release-watch.ts) says which models are new, what they cost and which are gone. The trial
 * (model-trial.ts) says which of two models did better. This garden turns both into changes of two committed files:
 *   - `start-trial`: a successor at the incumbent's price that the fleet's own CLI and subscription really serve gets its
 *     mounts rows and its trial record in one PR. The aliases stay on the incumbent, so the merge moves no traffic.
 *   - `adopt`: the candidate's trial makes it the default arm. That can come before the final verdict, while a holdout of
 *     tasks still runs the incumbent. The alias lead and every exact pin of the incumbent move to it, and the incumbent
 *     stays as the next candidate.
 *   - `roll-back`: the trial returns the default to the incumbent while the candidate leads. The same rows move back.
 *   - `prune`: a model the vendor retired, or one whose trial ended against it, leaves the table.
 * A dearer successor never reaches this garden's candidates: the watch asks the operator instead.
 *
 * A Codex release takes the same steps over the `capabilities.codex` rows. The successor watch (model-availability.ts)
 * records the account's catalog, and this garden reads OpenAI's prices when it lists an untried release. The incumbent is
 * the first entry of the rows its family leads. `start-trial` lists the release right behind it and registers one trial,
 * which covers all those rows; the router puts the trial's arm ahead of the row (model-trial.ts). `adopt` moves the winner
 * to the head of those rows, and older models trail. It changes no `capabilities.cash` row, and a withheld model
 * (withheld-models.ts) reaches no file.
 *
 * Every action is a reconciliation of the committed files with settled evidence, not a preference, so none waits on the
 * garden's class draw (`preempt`), and each class is judged by its PR: a merge credits it, and closing one declines it.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { CLAUDE_RELEASE_STATE_FILENAME, readClaudeReleaseState, type ClaudeRelease, type RetiredClaudeCandidate } from "./claude-release-watch.js";
import { withReceiptIdentity } from "./benchmark-run.js";
import { fixedClock, systemClock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import type { DeclinedGardenTarget, GardenAction, GardenCheckout, GardenerDeps, GardenSpec } from "./gardener.js";
import { CODEX_RELEASE_STATE_FILENAME, generationOf, OPENAI_PRICING_SOURCE, parseOpenAiPricing, readCodexReleaseState, readOpenAiPricing,
  type CodexPriceTier } from "./model-availability.js";
import { humanGatedFamily } from "./model-gate.js";
import { loadMounts, mountsPath } from "./mounts.js";
import { CLEARLY_BETTER_MAX_COST_RATIO, CODEX_TRIALS_KEY, MODEL_TRIALS_FILE, MODEL_TRIAL_RESULT_STEP, parseCodexModelTrials, parseModelTrials,
  type CodexTrialPrice, type ModelTrial } from "./model-trial.js";
import { escapeGrepLiteral, renderAcceptanceBlock } from "./plan-pr-emitter.js";
import { namesWithheldModel } from "./withheld-models.js";
import type { spawnWorker } from "./worker.js";

export const MODEL_ADOPTION_GARDEN_NAME = "model-adoption";
export type ModelAdoptionClass = "roll-back" | "adopt" | "start-trial" | "prune";
export const MODEL_ADOPTION_CLASSES: readonly ModelAdoptionClass[] = ["roll-back", "adopt", "start-trial", "prune"];

/** The two files this garden changes, as paths inside any checkout. */
const MOUNTS_FILE = relative("/", mountsPath("/"));
const TRIALS_PATH = join(dirname(MOUNTS_FILE), MODEL_TRIALS_FILE);
/** The same read bucket as the config garden: a pass with no changed file still looks at new verdicts this often. */
const MODEL_ADOPTION_BUCKET_MS = 6 * 3_600_000;

/** A committed trial, newest first in its file. A new one copies every other field from the record it follows. */
export type ModelTrialRecord = ModelTrial & {
  /** True when the trial's winner also had to review no worse than the baseline. */
  reviews?: boolean;
  /** True once a model it names has left the table. The record stays: it is why a lost release is not tried again. */
  closed?: boolean;
};

type Arm = "candidate" | "baseline";
const armOf = (value: unknown): Arm | null => (value === "candidate" || value === "baseline" ? value : null);

/** A trial's last ledger row, reduced to what promotion needs. */
export interface ModelTrialVerdict {
  status: string;
  winner: Arm | null;
  /** The arm new tasks should run by default now; it may name the candidate before the trial has ended. */
  defaultArm: Arm | null;
}

export interface ServedProbe {
  served: boolean;
  detail: string;
}

export interface ModelAdoptionInventory {
  releases: ClaudeRelease[];
  retired: RetiredClaudeCandidate[];
  mounts: string;
  trials: ModelTrialRecord[];
  verdicts: ReadonlyMap<string, ModelTrialVerdict>;
  /** Whether the fleet's CLI and subscription answered as each unregistered release, by model id. */
  probes: ReadonlyMap<string, ServedProbe>;
  /** The Codex releases against the rows their families lead. The account's catalog lists them, so none is probed. */
  codexReleases?: CodexRelease[];
  /** Why OpenAI's prices could not be read; no Codex release starts then. */
  codexPricesUnread?: string;
  codexTrials?: ModelTrialRecord[];
}

export interface CodexRelease {
  model: string;
  /** The capability its trial is registered under: the one whose work prefers Codex, so the trial gets tasks. */
  capability: string;
  incumbent: string;
  decision: "trial" | "operator" | "wait";
  reason: string;
  price: CodexPriceTier[];
  incumbentPrice: CodexPriceTier[];
}

/** The `sonnet` alias also carries the reviews, so its trial must compare reviews too (`reviews: true`) before it adopts. */
const REVIEWING_CAPABILITY = "balanced";

export interface ModelAdoptionAction extends GardenAction<ModelAdoptionClass> {
  capability: string;
  /** The model the action adds, moves to or removes. */
  model: string;
  /** The model it is measured against or moves from; absent for a retired one. */
  other?: string;
  /** Absent: a Claude action. */
  provider?: "codex";
  /** A Codex trial's registered prices. */
  prices?: { baseline: CodexTrialPrice; candidate: CodexTrialPrice };
}

// The table's own text.
// Edits keep every comment and every untouched line, so a reviewer sees only the rows that moved.

/** The lines of the block that `key:` opens under `parent`, as [first, end) line indexes, or undefined. */
function blockRange(lines: readonly string[], path: readonly string[]): { start: number; end: number; indent: number } | undefined {
  let start = 0;
  let end = lines.length;
  let indent = -1;
  for (const key of path) {
    const at = lines.findIndex((line, i) => i >= start && i < end && new RegExp(`^ *${key}:\\s*(?:#.*)?$`).test(line) && line.search(/\S/) > indent);
    if (at < 0) return undefined;
    indent = lines[at]!.search(/\S/);
    start = at + 1;
    const next = lines.findIndex((line, i) => i >= start && i < end && line.trim() !== "" && !line.trimStart().startsWith("#") && line.search(/\S/) <= indent);
    if (next >= 0) end = next;
  }
  return { start, end, indent };
}

const rowKey = (line: string): string | undefined => /^ *([A-Za-z0-9._-]+):/.exec(line)?.[1];

function rowIndex(lines: readonly string[], path: readonly string[], key: string): number {
  const range = blockRange(lines, path);
  return range === undefined ? -1 : lines.findIndex((line, i) => i >= range.start && i < range.end && rowKey(line) === key);
}

const CANDIDATES = ["capabilities", "claude_candidates"] as const;
const ALIAS_LEAD = ["capabilities", "claude_alias_lead"] as const;
const MODEL_ROWS = ["capabilities", "claude"] as const;

function requireRow(lines: readonly string[], path: readonly string[], key: string): number {
  const at = rowIndex(lines, path, key);
  if (at < 0) throw new Error(`model adoption: ${MOUNTS_FILE} has no ${[...path, key].join(".")} row`);
  return at;
}

/** Rewrite one capability's flow list, keeping its spacing and any trailing comment. */
function withCandidates(line: string, change: (models: string[]) => string[]): string {
  const match = /^(.*?\[)([^\]]*)(\].*)$/.exec(line);
  if (!match) throw new Error(`model adoption: a claude_candidates or codex row is not a one-line list: ${line.trim()}`);
  return `${match[1]}${change(match[2]!.split(",").map((model) => model.trim()).filter(Boolean)).join(", ")}${match[3]}`;
}

/** The table with `model` servable one place ahead of `incumbent`, and every alias still starting where it did. A listed model keeps its rows. */
export function withTrialCandidate(text: string, capability: string, model: string, incumbent: string): string {
  const lines = text.split("\n");
  const listed = requireRow(lines, CANDIDATES, capability);
  const known = candidatesOf(text, capability).includes(model);
  if (!known) lines[listed] = withCandidates(lines[listed]!, (models) => models.flatMap((id) => (id === incumbent ? [model, id] : [id])));
  if (rowIndex(lines, ALIAS_LEAD, capability) < 0) {
    const block = blockRange(lines, ALIAS_LEAD);
    const at = block?.start ?? blockRange(lines, CANDIDATES)!.end;
    lines.splice(at, 0, ...(block ? [] : ["  claude_alias_lead:"]), `    ${capability}: ${incumbent}`);
  }
  for (const path of [MODEL_ROWS, ["tiers"]] as const) {
    const at = rowIndex(lines, path, incumbent);
    if (at >= 0 && !known) lines.splice(at, 0, lines[at]!.replace(incumbent, model));
  }
  return lines.join("\n");
}

/** The table with the capability's alias lead, and every exact `model:` pin outside the ladder, moved `from` -> `to`. */
export function withLeadMoved(text: string, capability: string, from: string, to: string): string {
  const lines = text.split("\n");
  const lead = requireRow(lines, ALIAS_LEAD, capability);
  lines[lead] = lines[lead]!.replace(from, to);
  const ladder = blockRange(lines, ["capabilities"])!;
  const pin = new RegExp(`(\\bmodel: *)${from}(?![A-Za-z0-9._-])`);
  return lines.map((line, i) => (i >= ladder.start && i < ladder.end) || line.trimStart().startsWith("#") ? line : line.replace(pin, `$1${to}`)).join("\n");
}

/** The table without `model`: its place in the list, its ladder row and its tier row. */
export function withoutModel(text: string, capability: string, model: string): string {
  const lines = text.split("\n");
  const listed = requireRow(lines, CANDIDATES, capability);
  lines[listed] = withCandidates(lines[listed]!, (models) => models.filter((id) => id !== model));
  for (const path of [MODEL_ROWS, ["tiers"]] as const) {
    const at = rowIndex(lines, path, model);
    if (at >= 0) lines.splice(at, 1);
  }
  return lines.join("\n");
}

/** Where a capability's aliases start: its lead row, else the head of its list. */
export function aliasLeadInTable(text: string, capability: string): string | undefined {
  const lines = text.split("\n");
  const lead = rowIndex(lines, ALIAS_LEAD, capability);
  if (lead >= 0) return /: *([A-Za-z0-9._-]+)/.exec(lines[lead]!)?.[1];
  const listed = rowIndex(lines, CANDIDATES, capability);
  return listed < 0 ? undefined : /\[ *([A-Za-z0-9._-]+)/.exec(lines[listed]!)?.[1];
}

function candidatesOf(text: string, capability: string): string[] {
  const lines = text.split("\n");
  const listed = rowIndex(lines, CANDIDATES, capability);
  return listed < 0 ? [] : (/\[([^\]]*)\]/.exec(lines[listed]!)?.[1] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
}

/** True when anything but the capability's own ladder rows still names `model`: a pin with or without its date, another
 *  capability's list, a pay-per-token list, or the aliases, which start at it. */
function stillNamed(text: string, capability: string, model: string): boolean {
  if (aliasLeadInTable(text, capability) === model) return true;
  const lines = text.split("\n");
  const own = new Set([rowIndex(lines, MODEL_ROWS, model), rowIndex(lines, ["tiers"], model), rowIndex(lines, CANDIDATES, capability)]);
  const name = new RegExp(`(?<![A-Za-z0-9._-])${model.replace(/-\d{8}$/, "")}(?:-\\d{8})?(?![A-Za-z0-9._-])`, "g");
  // In a list a dated id is an entry of its own, so only a pin also counts the other form of the name.
  return lines.some((line, i) => !own.has(i) && !line.trimStart().startsWith("#") &&
    [...line.replace(/\s#.*$/, "").matchAll(name)].some((match) => match[0] === model || /\bmodel: *["']?$/.test(line.slice(0, match.index))));
}

/** One `capabilities.codex` row: its line, and the models it lists in order. */
interface CodexRow { capability: string; at: number; models: string[] }

function codexRowsOf(text: string): CodexRow[] {
  const lines = text.split("\n");
  const block = blockRange(lines, ["capabilities", "codex"]);
  if (block === undefined) return [];
  const rows: CodexRow[] = [];
  let capability = "";
  for (let at = block.start; at < block.end; at += 1) {
    const key = rowKey(lines[at]!);
    if (key === undefined) continue;
    const list = /^[^#]*\[([^\]]*)\]/.exec(lines[at]!)?.[1];
    if (list === undefined) capability = key;
    else rows.push({ capability, at, models: list.split(",").map((id) => id.trim()).filter(Boolean) });
  }
  return rows;
}

/** Rewrite each Codex row that `change` moves, keeping spacing and comments. */
function withCodexRows(text: string, change: (models: string[]) => string[]): string {
  const lines = text.split("\n");
  for (const row of codexRowsOf(text)) lines[row.at] = withCandidates(lines[row.at]!, change);
  return lines.join("\n");
}

/** `model` listed right behind the incumbent in each row the incumbent leads, so the merge moves no traffic. */
export const withCodexTrialCandidate = (text: string, model: string, incumbent: string): string =>
  withCodexRows(text, (models) => (models[0] !== incumbent || models.includes(model) ? models : [incumbent, model, ...models.slice(1)]));

/** `to` at the head of each row `from` led; `from` and the rest trail. */
export const withCodexHead = (text: string, from: string, to: string): string =>
  withCodexRows(text, (models) => (models[0] !== from ? models : [to, ...models.filter((id) => id !== to)]));

/** The Codex rows without `model`, which leads none of them when this is called. */
export const withoutCodexModel = (text: string, model: string): string =>
  withCodexRows(text, (models) => models.filter((id) => id !== model));

/** Each family that leads a Codex row, with the newest model its rows start at: the incumbent a release is compared with.
 *  Its trial is registered under the first capability it leads that prefers Codex, else the first it leads. */
function codexLeads(mounts: string): { capability: string; family: string; generation: number; incumbent: string }[] {
  const lines = mounts.split("\n");
  const prefersCodex = (capability: string): boolean => /: *codex\b/.test(lines[rowIndex(lines, ["capabilities", "provider_preference"], capability)] ?? "");
  const found = new Map<string, { capability: string; family: string; generation: number; incumbent: string }>();
  for (const { capability, models } of codexRowsOf(mounts)) {
    const incumbent = models[0] ?? "";
    const parsed = generationOf(incumbent);
    if (!parsed) continue;
    const held = found.get(parsed.family);
    const lead = parsed.generation > (held?.generation ?? -Infinity) ? { incumbent, ...parsed } : held!;
    const tried = held && (prefersCodex(held.capability) || !prefersCodex(capability)) ? held.capability : capability;
    found.set(parsed.family, { ...lead, capability: tried });
  }
  return [...found.values()];
}

/** No tier of `price` costs more than the incumbent's in the same place, cached input included. */
const codexNoDearer = (price: readonly CodexPriceTier[], incumbent: readonly CodexPriceTier[]): boolean =>
  price.length === incumbent.length && price.every((tier, i) => {
    const lead = incumbent[i]!;
    return tier.inputUsdPerMillion <= lead.inputUsdPerMillion && tier.outputUsdPerMillion <= lead.outputUsdPerMillion &&
      (tier.cachedInputUsdPerMillion ?? tier.inputUsdPerMillion) <= (lead.cachedInputUsdPerMillion ?? lead.inputUsdPerMillion);
  });

const codexPriceText = (tiers: readonly CodexPriceTier[]): string =>
  tiers.map((tier) => `$${tier.inputUsdPerMillion} in / $${tier.outputUsdPerMillion} out per 1M`).join(", then ");

/** Every listed successor of each family the Codex rows lead, newest first and each priced on its own, so a dearer or
 *  unpriced one hides no older one that qualifies. A human-gated or withheld model is never one. */
export function classifyCodexReleases(mounts: string, listed: readonly string[], prices: ReadonlyMap<string, CodexPriceTier[]>,
  withheld: (model: string) => boolean = namesWithheldModel): CodexRelease[] {
  return codexLeads(mounts).flatMap(({ capability, family, generation, incumbent }) => {
    const incumbentPrice = prices.get(incumbent) ?? [];
    return listed
      .flatMap((model) => {
        const parsed = generationOf(model);
        return parsed?.family === family && parsed.generation > generation && humanGatedFamily(model) === undefined && !withheld(model)
          ? [{ model, generation: parsed.generation }] : [];
      })
      .sort((a, b) => b.generation - a.generation)
      .map(({ model }) => {
        const price = prices.get(model) ?? [];
        // The positive control: with no price for the model the fleet runs, nothing is compared.
        const unpriced = incumbentPrice.length === 0 ? incumbent : price.length === 0 ? model : undefined;
        const decision = unpriced !== undefined ? "wait" as const : codexNoDearer(price, incumbentPrice) ? "trial" as const : "operator" as const;
        const reason = unpriced !== undefined ? `the standard-tier table has no price for ${unpriced}`
          : `${model} costs ${codexPriceText(price)}; ${incumbent} costs ${codexPriceText(incumbentPrice)}`;
        return { model, capability, incumbent, decision, reason, price, incumbentPrice };
      });
  });
}

// What the evidence says.

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["concluded", "underpowered", "stopped-harm"]);

/** What the newest trial of a candidate, at one effort in one capability, says now. */
interface CandidateEvidence {
  capability: string;
  candidate: string;
  baseline: string;
  /** The model the aliases should start at; undefined when the trial has not said, or may not say for this capability. */
  lead?: string;
  /** False while the trial still needs both models in the table. */
  ended: boolean;
  /** True once the trial ended against the candidate. */
  lost: boolean;
  /** True once the trial ended for the candidate, which then keeps serving that trial's work. */
  won: boolean;
  why: string;
}

/** One row per candidate and effort. A trial at an effort of its own moves no alias, because an alias runs at its mount's effort: the router serves
 *  that trial's winner itself. */
export function candidateEvidence(trials: readonly ModelTrialRecord[], verdicts: ReadonlyMap<string, ModelTrialVerdict>): CandidateEvidence[] {
  const newest = trials.filter((trial, i) => trials.findIndex((other) =>
    other.capability === trial.capability && other.arms.candidate.modelId === trial.arms.candidate.modelId &&
    other.arms.candidate.effort === trial.arms.candidate.effort) === i);
  return newest.map((trial) => {
    const verdict = verdicts.get(trial.id);
    const candidate = trial.arms.candidate.modelId;
    const baseline = trial.arms.baseline.modelId;
    // A Codex row serves builds and fixes; the reviews stay with their role preference, so none is compared.
    const unreviewed = trial.provider !== "codex" && trial.capability === REVIEWING_CAPABILITY && trial.reviews !== true;
    const { effort } = trial.arms.candidate;
    const lead = effort !== undefined ? undefined : verdict?.defaultArm === "baseline" ? baseline : verdict?.defaultArm === "candidate" && !unreviewed ? candidate : undefined;
    const ended = verdict !== undefined && TERMINAL_STATUSES.has(verdict.status);
    return { capability: trial.capability, candidate, baseline, ended, ...(lead === undefined ? {} : { lead }),
      lost: ended && (verdict.winner === "baseline" || verdict.status === "stopped-harm"), won: ended && verdict.winner === "candidate",
      why: `${trial.id} ${verdict === undefined ? "has no result yet"
        : `is ${verdict.status}: default ${verdict.defaultArm ?? "unset"}, winner ${verdict.winner ?? "none"}`}${unreviewed ? "; it compared no reviews" : ""}${effort === undefined ? "" : `; it tries ${effort} effort, so it moves no alias`}` };
  });
}

/** A new trial's rules: the template's, under the cost limit for new trials, with as many days to decide. */
const decisionFrom = (template: ModelTrialRecord, today: string): ModelTrialRecord["decision"] => ({ ...template.decision, clearlyBetterMaxCostRatio: CLEARLY_BETTER_MAX_COST_RATIO,
  stopOn: fixedClock(Date.parse(today) + Date.parse(template.decision.stopOn) - Date.parse(template.startedOn)).iso().slice(0, 10) });

/** A new trial's record: the newest one's rules, taken from this capability when it has had a trial before, and as many days to decide. */
export function trialRecordFor(release: Pick<ClaudeRelease, "model" | "incumbent" | "capability">, trials: readonly ModelTrialRecord[], today: string): ModelTrialRecord {
  const template = trials.find((trial) => trial.capability === release.capability) ?? trials[0];
  if (template === undefined) throw new Error(`model adoption: ${TRIALS_PATH} holds no record whose rules a new trial can follow`);
  const { reviews, closed: _closed, ...rules } = template;
  return { ...rules, ...(release.capability === REVIEWING_CAPABILITY && reviews ? { reviews } : {}), id: `${release.model}-vs-${release.incumbent}`, capability: release.capability, startedOn: today,
    decision: decisionFrom(template, today),
    arms: { baseline: { ...template.arms.baseline, modelId: release.incumbent }, candidate: { ...template.arms.candidate, modelId: release.model } } };
}

/** A Codex trial takes only the template's rules: no sealed builds, reviews or wait, which run Claude. */
function codexTrialRecordFor(action: ModelAdoptionAction, templates: readonly ModelTrialRecord[], today: string): ModelTrialRecord {
  const template = templates.find((trial) => trial.capability === action.capability) ?? templates[0];
  if (template === undefined) throw new Error(`model adoption: ${TRIALS_PATH} holds no record whose rules a new trial can follow`);
  const { capability, model, other, prices } = action;
  return { id: `${model}-vs-${other}`, capability, provider: "codex", startedOn: today, decision: decisionFrom(template, today),
    arms: { baseline: { modelId: other!, price: prices!.baseline }, candidate: { modelId: model, price: prices!.candidate } } };
}

/** The same reconciliation for the Codex rows and trials. */
function codexAdoptionActions(inv: ModelAdoptionInventory, declined: readonly DeclinedGardenTarget<string>[]): ModelAdoptionAction[] {
  const trials = inv.codexTrials ?? [];
  const rows = codexRowsOf(inv.mounts);
  const lists = (model: string): boolean => rows.some((row) => row.models.includes(model));
  const leads = (model: string): boolean => rows.some((row) => row.models[0] === model);
  const evidence = candidateEvidence(trials, inv.verdicts);
  const actions: ModelAdoptionAction[] = [];
  for (const e of evidence) {
    if (e.lead === undefined) continue;
    const from = e.lead === e.candidate ? e.baseline : e.candidate;
    if (!leads(from) || !lists(e.lead)) continue;
    actions.push({ provider: "codex", class: e.lead === e.candidate ? "adopt" : "roll-back", target: `codex:${from}->${e.lead}`,
      capability: e.capability, model: e.candidate, other: e.baseline, reason: e.why });
  }
  const inTrial = new Set(evidence.filter((e) => !e.ended).flatMap((e) => [e.candidate, e.baseline]));
  // A head that this plan moves is no incumbent: its release is compared with the new head on the next pass.
  const taken = new Set(actions.map((a) => (a.class === "adopt" ? a.other! : a.model)));
  for (const { model, capability, incumbent, decision, reason, price, incumbentPrice } of inv.codexReleases ?? []) {
    // One trial at a time on a family's rows: a second would split the same tasks. A release tried once is not tried again.
    if (inTrial.has(incumbent) || taken.has(incumbent) || decision !== "trial" || inv.trials.length + trials.length === 0) continue;
    const target = `codex:${model}`;
    // The newest qualifying release goes first. One the operator declined leaves the place to the next.
    if (trials.some((trial) => trial.arms.candidate.modelId === model) || declined.some((d) => d.class === "start-trial" && d.target === target)) continue;
    taken.add(incumbent);
    actions.push({ provider: "codex", class: "start-trial", target, capability, model, other: incumbent, reason,
      prices: { baseline: incumbentPrice[0]!, candidate: price[0]! } });
  }
  const winners = new Set(evidence.filter((e) => e.won).map((e) => e.candidate));
  for (const e of evidence) {
    if (!e.lost || inTrial.has(e.candidate) || winners.has(e.candidate) || leads(e.candidate) || !lists(e.candidate)) continue;
    actions.push({ provider: "codex", class: "prune", target: `codex:${e.candidate}`, capability: e.capability, model: e.candidate, other: e.baseline,
      reason: `it lost its trial: ${e.why}` });
  }
  return actions;
}

/** Every reconciliation the committed files still need, the ones that protect the fleet first. */
export function modelAdoptionCandidates(inv: ModelAdoptionInventory, declined: readonly DeclinedGardenTarget<string>[] = []): ModelAdoptionAction[] {
  const evidence = candidateEvidence(inv.trials, inv.verdicts);
  const lead = (capability: string) => aliasLeadInTable(inv.mounts, capability);
  const actions: ModelAdoptionAction[] = [];
  // Aliases and pins never move onto a model that is gone: it answers nothing, and the table may no longer hold it.
  const usable = (e: CandidateEvidence): boolean => candidatesOf(inv.mounts, e.capability).includes(e.lead!) && !inv.retired.some((r) => r.model === e.lead);
  for (const e of evidence.filter((each) => each.lead !== undefined && usable(each))) {
    const row = { capability: e.capability, model: e.candidate, other: e.baseline, reason: e.why };
    if (e.lead === e.baseline && lead(e.capability) === e.candidate) {
      actions.push({ ...row, class: "roll-back", target: `${e.capability}:${e.candidate}->${e.baseline}` });
    }
    if (e.lead === e.candidate && lead(e.capability) === e.baseline) {
      actions.push({ ...row, class: "adopt", target: `${e.capability}:${e.baseline}->${e.candidate}` });
    }
  }
  // One trial at a time in a capability: a second would split the same tasks and slow both answers.
  const busy = new Set(evidence.filter((e) => !e.ended).map((e) => e.capability));
  for (const release of inv.releases) {
    if (busy.has(release.capability) || release.decision !== "trial" || inv.probes.get(release.model)?.served !== true || inv.trials.length === 0) continue;
    if (inv.trials.some((trial) => trial.arms.candidate.modelId === release.model) || lead(release.capability) !== release.incumbent) continue;
    actions.push({ class: "start-trial", target: `${release.capability}:${release.model}`, capability: release.capability,
      model: release.model, other: release.incumbent, reason: release.reason });
  }
  const inTrial = new Set(evidence.filter((e) => !e.ended).flatMap((e) => [e.candidate, e.baseline]));
  const winners = new Set(evidence.filter((e) => e.won).map((e) => `${e.capability}:${e.candidate}`));
  const takingPins = new Set(actions.map((a) => (a.class === "roll-back" ? a.other : a.model)));
  const gone = [
    ...inv.retired.map((r) => ({ capability: r.capability, model: r.model, reason: r.retiredOn ? `Anthropic retired it on ${r.retiredOn}` : "Anthropic lists it as retired" })),
    ...evidence.filter((e) => e.lost && !winners.has(`${e.capability}:${e.candidate}`) && lead(e.capability) !== e.candidate).map((e) => ({ capability: e.capability, model: e.candidate, reason: `it lost its trial: ${e.why}` })),
  ];
  for (const { capability, model, reason } of gone) {
    if (inTrial.has(model) || takingPins.has(model) || !candidatesOf(inv.mounts, capability).includes(model) || stillNamed(inv.mounts, capability, model)) continue;
    actions.push({ class: "prune", target: `${capability}:${model}`, capability, model, reason });
  }
  actions.push(...codexAdoptionActions(inv, declined));
  return actions.filter((action, i) => !declined.some((d) => d.class === action.class && d.target === action.target) &&
    actions.findIndex((other) => other.class === action.class && other.target === action.target) === i);
}

// The files.

const readTrials = (root: string, parse: (source: string) => ModelTrialRecord[] = parseModelTrials): ModelTrialRecord[] => {
  const path = join(root, TRIALS_PATH);
  return existsSync(path) ? parse(readFileSync(path, "utf8")) : [];
};

/** The last result row of each trial, in ledger order. */
export function trialVerdicts(rows: ReadonlyArray<Record<string, unknown>>): Map<string, ModelTrialVerdict> {
  const verdicts = new Map<string, ModelTrialVerdict>();
  for (const row of rows) {
    if (row.step !== MODEL_TRIAL_RESULT_STEP || typeof row.trial_id !== "string" || typeof row.status !== "string") continue;
    verdicts.set(row.trial_id, { status: row.status, winner: armOf(row.winner), defaultArm: armOf(row.default_arm) });
  }
  return verdicts;
}

export interface ModelAdoptionPorts {
  /** Ask the fleet's own CLI and subscription for one short answer from exactly `model`. */
  probe: (model: string) => Promise<ServedProbe>;
  /** The ledger's `model_trial.result` rows, oldest first. The caller reads them, because importing the config garden's
   *  reader here would add this module to the source tree's import ring. */
  ledgerRows: () => ReadonlyArray<Record<string, unknown>>;
  /** OpenAI's pricing page. Absent: the public page. */
  readCodexPricing?: () => Promise<string>;
  /** Which models may not be named in public yet. Absent: the committed list (withheld-models.ts). */
  withheld?: (model: string) => boolean;
}

/** One short answer from exactly `model`, on the fleet's own CLI and subscription. The router may fall back to an older
 *  model when the CLI or the plan does not know this one, so only the served model's own name counts. */
export async function probeServedModel(model: string, opts: { repoRoot: string; spawn: typeof spawnWorker }): Promise<ServedProbe> {
  try {
    const result = await opts.spawn(withReceiptIdentity({ cwd: opts.repoRoot, settingsFile: join(opts.repoRoot, "settings", "worker.json"),
      permissionMode: "bypassPermissions", prompt: "Reply with the single word OK.", model, effort: "low", maxTurns: 1, tools: [], mountProvider: "claude" },
    { taskId: "MODEL-ADOPTION", runId: `model-adoption-probe-${model}` }));
    if (result.isError) return { served: false, detail: result.text.slice(0, 200) || "the call failed with no text" };
    if (!result.servedModel) return { served: false, detail: result.servedModelReason ?? "no served model was reported" };
    const served = result.servedModel === model || result.servedModel.replace(/-\d{8}$/, "") === model;
    return { served, detail: `answered as ${result.servedModel}` };
  } catch (error) {
    // Not served yet, for the reason the scorecard shows; the next read bucket asks again.
    return { served: false, detail: String((error as Error)?.message ?? error).slice(0, 200) };
  }
}

/** Apply `actions` to the checkout's two files, refusing a table the loader would refuse. Returns the paths changed. */
export function applyModelAdoption(root: string, actions: readonly ModelAdoptionAction[], today: string): string[] {
  const path = mountsPath(root);
  const before = readFileSync(path, "utf8");
  let text = before;
  const trials = readTrials(root);
  const codexTrials = readTrials(root, parseCodexModelTrials);
  const added: ModelTrialRecord[] = [];
  const addedCodex: ModelTrialRecord[] = [];
  const pruned = new Set<string>();
  for (const action of actions) {
    const { class: actionClass, capability, model, other, provider } = action;
    const codex = provider === "codex";
    if (actionClass === "start-trial") {
      text = codex ? withCodexTrialCandidate(text, model, other!) : withTrialCandidate(text, capability, model, other!);
      if (codex) addedCodex.push(codexTrialRecordFor(action, [...codexTrials, ...trials], today));
      else added.push(trialRecordFor({ model, incumbent: other!, capability }, trials, today));
    } else if (actionClass === "adopt") text = codex ? withCodexHead(text, other!, model) : withLeadMoved(text, capability, other!, model);
    else if (actionClass === "roll-back") text = codex ? withCodexHead(text, model, other!) : withLeadMoved(text, capability, model, other!);
    else {
      text = codex ? withoutCodexModel(text, model) : withoutModel(text, capability, model);
      pruned.add(model);
    }
  }
  const paths: string[] = [];
  if (text !== before) {
    writeAtomic(path, text);
    loadMounts(path);
    paths.push(MOUNTS_FILE);
  }
  // Claude and Codex ids never meet, so one set closes both lists.
  const closing = (records: ModelTrialRecord[]): ModelTrialRecord[] => records.map((trial) =>
    (!trial.closed && (pruned.has(trial.arms.candidate.modelId) || pruned.has(trial.arms.baseline.modelId)) ? { ...trial, closed: true } : trial));
  const kept = closing(trials);
  const keptCodex = closing(codexTrials);
  const changed = added.length + addedCodex.length > 0 || kept.some((trial, i) => trial !== trials[i]) || keptCodex.some((trial, i) => trial !== codexTrials[i]);
  if (changed) {
    // Newest first: the router sends a task to the first trial that covers it, and a decided trial still covers its capability.
    const file = join(root, TRIALS_PATH);
    const document = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
    const codex = [...addedCodex, ...keptCodex];
    const registered = JSON.stringify({ ...document, trials: [...added, ...kept], ...(codex.length > 0 ? { [CODEX_TRIALS_KEY]: codex } : {}) }, null, 2) + "\n";
    parseModelTrials(registered);
    parseCodexModelTrials(registered);
    writeAtomic(file, registered);
    paths.push(TRIALS_PATH);
  }
  return paths;
}

const TITLES: Record<ModelAdoptionClass, string> = {
  "start-trial": "feat(mounts): the model adoption gardener starts a trial of a same-price release",
  adopt: "feat(mounts): the model adoption gardener adopts a trial's winner",
  "roll-back": "fix(mounts): the model adoption gardener returns to the model that won",
  prune: "chore(mounts): the model adoption gardener removes models that are gone",
};

const CODEX_CLAIMS: Record<ModelAdoptionClass, (action: ModelAdoptionAction) => string> = {
  "start-trial": (a) => `${a.model} is on trial against ${a.other}, where its family's Codex rows still start`,
  adopt: (a) => `the Codex rows that ${a.other} led start at ${a.model}`,
  "roll-back": (a) => `the Codex rows start at ${a.other} again`,
  prune: (a) => `the Codex rows no longer list ${a.model}`,
};

const CLAIMS: Record<ModelAdoptionClass, (action: ModelAdoptionAction) => string> = {
  "start-trial": (a) => `${a.model} is on trial against ${a.other}, where the ${a.capability} aliases still start`,
  adopt: (a) => `the ${a.capability} aliases start at ${a.model}`,
  "roll-back": (a) => `the ${a.capability} aliases start at ${a.other} again`,
  prune: (a) => `the ${a.capability} candidates no longer hold ${a.model}`,
};

/** The `grep:` proof that `path` holds `line` as one whole line. */
const exactLineProof = (path: string, line: string): string => `grep: ^${escapeGrepLiteral(line)}$ in ${path}`;

/** One proof per action: the line that action wrote, as it now reads. A listed model starts its trial with no new table row. */
function prBody(root: string, actions: readonly ModelAdoptionAction[], before: string): string {
  const table = readFileSync(mountsPath(root), "utf8");
  const lines = table.split("\n");
  const trials = readTrials(root);
  const codexTrials = readTrials(root, parseCodexModelTrials);
  /** A row the action rewrote, as a line the table did not hold before. */
  const old = new Set(before.split("\n"));
  const codexRow = (a: ModelAdoptionAction): string => {
    const written = codexRowsOf(table).filter((row) => !old.has(lines[row.at]!));
    return lines[written.find((row) => (a.class === "prune" ? !row.models.includes(a.model) : row.models[0] === (a.class === "adopt" ? a.model : a.other)))!.at]!;
  };
  const proofOf = (a: ModelAdoptionAction): string => {
    if (a.class === "start-trial") {
      const record = (a.provider === "codex" ? codexTrials : trials).find((trial) => trial.arms.candidate.modelId === a.model)!;
      return exactLineProof(TRIALS_PATH, `      "id": ${JSON.stringify(record.id)},`);
    }
    return exactLineProof(MOUNTS_FILE, a.provider === "codex" ? codexRow(a) : lines[requireRow(lines, a.class === "prune" ? CANDIDATES : ALIAS_LEAD, a.capability)]!);
  };
  return [
    "The model adoption gardener reconciles the mounts table with settled evidence.",
    "",
    ...actions.map((a) => `- **${a.class}** \`${a.model}\` (${a.capability}): ${a.reason}`),
    "",
    renderAcceptanceBlock(actions.map((a) => ({ claim: (a.provider === "codex" ? CODEX_CLAIMS : CLAIMS)[a.class](a), proof: proofOf(a) }))),
  ].join("\n");
}

const mtime = (path: string): number => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;

export function modelAdoptionGardenSpec(deps: GardenerDeps, ports: ModelAdoptionPorts): GardenSpec<ModelAdoptionClass, ModelAdoptionInventory, ModelAdoptionAction, GardenCheckout> {
  const clock = deps.clock ?? systemClock;
  const releasePath = join(deps.stateDir, CLAUDE_RELEASE_STATE_FILENAME);
  const codexPath = join(deps.stateDir, CODEX_RELEASE_STATE_FILENAME);
  const withheld = ports.withheld ?? namesWithheldModel;
  /** The listed Codex releases no trial has tried, priced. The page is read only when there is one. */
  const codexReleases = async (mounts: string, tried: ReadonlySet<string>): Promise<Pick<ModelAdoptionInventory, "codexReleases" | "codexPricesUnread">> => {
    const listed = (readCodexReleaseState(codexPath)?.listed ?? []).filter((model) => !tried.has(model));
    if (classifyCodexReleases(mounts, listed, new Map(), withheld).length === 0) return {};
    try {
      const prices = parseOpenAiPricing(await (ports.readCodexPricing ?? readOpenAiPricing)());
      // The positive control: a page that prices none of the models the rows name has moved, and never reads as "nothing new".
      if (!codexRowsOf(mounts).some((row) => row.models.some((model) => prices.has(model)))) throw new Error("the standard-tier table prices no model the fleet routes");
      return { codexReleases: classifyCodexReleases(mounts, listed, prices, withheld) };
    } catch (error) {
      const reason = `Codex price read refused (${OPENAI_PRICING_SOURCE}): ${String((error as Error)?.message ?? error)}`;
      return { codexPricesUnread: reason };
    }
  };
  return {
    name: MODEL_ADOPTION_GARDEN_NAME,
    classes: MODEL_ADOPTION_CLASSES,
    decision: MODEL_ADOPTION_CLASSES,
    preempt: () => true,
    cheapFingerprint: () => [mtime(releasePath), mtime(codexPath), mtime(mountsPath(deps.repoRoot)), mtime(join(deps.repoRoot, TRIALS_PATH)),
      Math.floor(clock.now() / MODEL_ADOPTION_BUCKET_MS)].join(","),
    inventory: () => { throw new Error("model adoption: the release probe needs the awaited inventory"); },
    inventoryAsync: async () => {
      const reading = readClaudeReleaseState(releasePath);
      const trials = readTrials(deps.repoRoot);
      const releases = reading?.releases ?? [];
      const probes = new Map<string, ServedProbe>();
      for (const release of releases) {
        if (release.decision !== "trial" || trials.length === 0 || trials.some((trial) => trial.arms.candidate.modelId === release.model)) continue;
        probes.set(release.model, await ports.probe(release.model));
      }
      const mounts = readFileSync(mountsPath(deps.repoRoot), "utf8");
      // A trial of a model that has since been withheld moves no public file either.
      const codexTrials = readTrials(deps.repoRoot, parseCodexModelTrials).filter(({ arms }) => !withheld(arms.baseline.modelId) && !withheld(arms.candidate.modelId));
      const inv: ModelAdoptionInventory = { releases, retired: reading?.retired ?? [], mounts, trials, probes, codexTrials,
        ...(await codexReleases(mounts, new Set(codexTrials.map((trial) => trial.arms.candidate.modelId)))), verdicts: trialVerdicts(ports.ledgerRows()) };
      // Settled changes land first; with none left, an unread price page fails the pass, so the overseer sees it.
      if (inv.codexPricesUnread !== undefined && modelAdoptionCandidates(inv).length === 0) throw new Error(inv.codexPricesUnread);
      return inv;
    },
    fingerprint: (inv) => JSON.stringify(modelAdoptionCandidates(inv).map((a) => [a.class, a.target])),
    candidates: (inv, _rng, declined) => modelAdoptionCandidates(inv, declined),
    pendingTargets: (plan) => plan.actions.map((a) => ({ class: a.class, target: a.target })),
    scorecard: (inv, plan) => ({
      releases: inv.releases.map((r) => ({ model: r.model, decision: r.decision, ...(inv.probes.has(r.model) ? inv.probes.get(r.model) : {}) })),
      codexReleases: (inv.codexReleases ?? []).map(({ model, capability, decision, reason }) => ({ model, capability, decision, reason })),
      ...(inv.codexPricesUnread === undefined ? {} : { codexPricesUnread: inv.codexPricesUnread }),
      trials: candidateEvidence([...inv.trials, ...(inv.codexTrials ?? [])], inv.verdicts).map(({ candidate, why }) => ({ candidate, why })),
      retired: inv.retired.map((r) => r.model), proposed: plan.actions.map((a) => `${a.class} ${a.target}`),
    }),
    apply: (ws, plan) => {
      const acting = plan.actions[0];
      if (!acting) return undefined;
      const before = readFileSync(mountsPath(ws.root), "utf8");
      const paths = applyModelAdoption(ws.root, plan.actions, clock.iso().slice(0, 10));
      return paths.length === 0 ? undefined : { paths, title: TITLES[acting.class], body: prBody(ws.root, plan.actions, before) };
    },
  };
}
