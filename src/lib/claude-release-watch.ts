/**
 * lib/claude-release-watch.ts: the daily watch that notices a Claude release without a person.
 *
 * The successor watch (model-availability.ts) reads the Azure and Codex catalogs and knows `gpt-*` ids only, so on
 * 2026-12-21 Claude 5.6 launched and nothing in the fleet saw it. Anthropic publishes the two facts a release decision
 * needs as plain markdown: exact model ids with their lifecycle state, and prices. This module reads both, compares each
 * newer model of a family the mounts table already routes with that family's lead, and decides:
 *   - `trial`: active, priced, and no price tier above the lead's. The trial starts with no operator step.
 *   - `operator`: priced above the lead. A person decides once; the ask names both prices.
 *   - `wait`: active but not priced yet. The next daily read asks again.
 * It also names every routed candidate the vendor has retired, so the table can be pruned.
 *
 * A page whose shape moved must never read as "nothing new". Each read first finds the lead of every routed family in
 * BOTH tables (the positive control) and refuses the whole reading when one is absent. One row with a state word this
 * module does not know is recorded and starts nothing; a page where no row has a known word is refused.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { systemClock, type Clock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { watchSuccessorModels, type SuccessorAlert, type SuccessorWatchOptions, type SuccessorWatchReading } from "./model-availability.js";
import { humanGatedFamily } from "./model-gate.js";
import { readWantedModels, WANTED_MODEL_STATE_FILENAME, watchWantedModels, type WantedModel, type WantedModelWatchOptions } from "./wanted-models.js";
import { claudeAliasLeadOf, claudeModelDisplayName, loadMounts, mountsPath, type CapabilityLadder } from "./mounts.js";

export const CLAUDE_PRICING_URL = "https://platform.claude.com/docs/en/about-claude/pricing.md";
export const CLAUDE_LIFECYCLE_URL = "https://platform.claude.com/docs/en/about-claude/model-deprecations.md";
/** BACKSTOP: the two pages were 41 KB and 15 KB on 2026-12-21; this only stops a hostile or broken response. */
export const MAX_CLAUDE_DOC_BYTES = 2 * 1024 * 1024;
/** BACKSTOP: a docs page answers in well under a second; this fires only on a request that has hung. */
export const CLAUDE_DOC_TIMEOUT_MS = 20_000;
/** How a ledger row and an alert name these two pages, beside the `cash` and `codex` catalogs. */
export const CLAUDE_DOCS_SOURCE = "claude-docs";
export const CLAUDE_RELEASE_STATE_FILENAME = "claude-release-watch.json";

/** One price tier. A model has more than one when its price depends on the prompt length (Haiku 5.5). */
export interface ClaudePriceTier {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
}

const CLAUDE_LIFECYCLE_STATES = ["active", "legacy", "deprecated", "retired"] as const;
/** The page's own four words; `unknown` is any other, which never makes a model a release or a retired one by itself. */
export type ClaudeLifecycleState = (typeof CLAUDE_LIFECYCLE_STATES)[number] | "unknown";
export interface ClaudeLifecycleRow {
  model: string;
  state: ClaudeLifecycleState;
  /** The page's word, kept only for an `unknown` state. */
  stateText?: string;
  /** The announced retirement day, `YYYY-MM-DD`; absent for "Not sooner than" and "To be announced". */
  retiresOn?: string;
}

export type ClaudeReleaseDecision = "trial" | "operator" | "wait";
export interface ClaudeRelease {
  model: string;
  capability: string;
  /** The model the capability's aliases start at, which a listed release under trial can precede: the model a trial compares with. */
  incumbent: string;
  decision: ClaudeReleaseDecision;
  reason: string;
  price: ClaudePriceTier[];
  incumbentPrice: ClaudePriceTier[];
}

export interface RetiredClaudeCandidate {
  model: string;
  capability: string;
  retiredOn: string | null;
}

export interface ClaudeReleaseReading {
  status: "measured" | "refused";
  readAt: string;
  releases: ClaudeRelease[];
  retired: RetiredClaudeCandidate[];
  /** The models whose state word is new to this module, each with that word. */
  unknownStates?: { model: string; stateText: string }[];
  refusedReason?: string;
}

function tableRows(markdown: string, heading: string): string[][] {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim().toLowerCase() === heading.toLowerCase());
  if (start < 0) return [];
  const rows: string[][] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2} /.test(line)) break;
    if (!line.trimStart().startsWith("|")) {
      if (rows.length > 0) break;
      continue;
    }
    rows.push(line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()));
  }
  // The header and its rule are not data.
  return rows.slice(2);
}

/** Column index by header text, so an added column never shifts a price into the wrong field. */
function headerIndex(markdown: string, heading: string, name: RegExp): number {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim().toLowerCase() === heading.toLowerCase());
  const header = start < 0 ? undefined : lines.slice(start + 1).find((line) => line.trimStart().startsWith("|"));
  return header === undefined ? -1 : header.trim().replace(/^\||\|$/g, "").split("|").findIndex((cell) => name.test(cell.trim()));
}

const dollars = (cell: string | undefined): number | undefined => {
  const match = /^\$(\d+(?:\.\d+)?) \/ MTok/.exec(cell ?? "");
  return match ? Number(match[1]) : undefined;
};

/** The model price table: display name without the vendor (`Opus 5.6`) to its tiers, in page order. */
export function parseClaudePricing(markdown: string): Map<string, ClaudePriceTier[]> {
  const input = headerIndex(markdown, "## Model pricing", /^base input tokens$/i);
  const output = headerIndex(markdown, "## Model pricing", /^output tokens$/i);
  const prices = new Map<string, ClaudePriceTier[]>();
  if (input < 0 || output < 0) return prices;
  for (const row of tableRows(markdown, "## Model pricing")) {
    const name = /^Claude ([A-Z][a-z]+ \d+(?:\.\d+)?)(?= |$)/.exec(row[0] ?? "")?.[1];
    const inputUsdPerMillion = dollars(row[input]);
    const outputUsdPerMillion = dollars(row[output]);
    if (!name || inputUsdPerMillion === undefined || outputUsdPerMillion === undefined) continue;
    prices.set(name, [...(prices.get(name) ?? []), { inputUsdPerMillion, outputUsdPerMillion }]);
  }
  return prices;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function announcedDay(cell: string): string | undefined {
  const match = /^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/.exec(cell);
  const month = match ? MONTHS.indexOf(match[1]!.toLowerCase()) : -1;
  return month < 0 ? undefined : `${match![3]}-${String(month + 1).padStart(2, "0")}-${match![2]!.padStart(2, "0")}`;
}

/** The model status table: exact API ids with their state. An unknown state word is kept as unknown, never guessed. */
export function parseClaudeLifecycle(markdown: string): ClaudeLifecycleRow[] {
  return tableRows(markdown, "## Model status").flatMap((row): ClaudeLifecycleRow[] => {
    const model = (row[0] ?? "").replace(/`/g, "");
    if (!/^claude-[a-z0-9-]+$/.test(model)) return [];
    const stateText = (row[1] ?? "").slice(0, 40);
    const state = CLAUDE_LIFECYCLE_STATES.find((known) => known === stateText.toLowerCase());
    const retiresOn = announcedDay(row[3] ?? "");
    return [{ model, ...(state === undefined ? { state: "unknown" as const, stateText } : { state }), ...(retiresOn ? { retiresOn } : {}) }];
  });
}

function familyVersion(model: string): { family: string; version: [number, number] } | undefined {
  const match = /^([A-Za-z]+) (\d+)(?:\.(\d+))?$/.exec(claudeModelDisplayName(model) ?? "");
  return match ? { family: match[1]!.toLowerCase(), version: [Number(match[2]), Number(match[3] ?? 0)] } : undefined;
}

const newer = (a: readonly [number, number], b: readonly [number, number]): boolean => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

const priceText = (tiers: readonly ClaudePriceTier[]): string =>
  tiers.map((tier) => `$${tier.inputUsdPerMillion} in / $${tier.outputUsdPerMillion} out per 1M`).join(", then ");

/** No tier of `price` costs more than the incumbent's tier in the same place. A different tier count is not comparable. */
function noDearer(price: readonly ClaudePriceTier[], incumbent: readonly ClaudePriceTier[]): boolean {
  return price.length === incumbent.length && price.every((tier, i) =>
    tier.inputUsdPerMillion <= incumbent[i]!.inputUsdPerMillion && tier.outputUsdPerMillion <= incumbent[i]!.outputUsdPerMillion);
}

/** Compare the vendor's two tables with the routed candidates. Throws when the pages fail their positive control. */
export function classifyClaudeReleases(
  capabilities: Pick<CapabilityLadder, "claudeCandidates" | "claudeAliasLead">,
  pages: { pricing: string; lifecycle: string },
  today: string,
): Pick<ClaudeReleaseReading, "releases" | "retired" | "unknownStates"> {
  const prices = parseClaudePricing(pages.pricing);
  const lifecycle = parseClaudeLifecycle(pages.lifecycle);
  if (lifecycle.length > 0 && lifecycle.every((row) => row.state === "unknown")) throw new Error("the lifecycle page has no row with a state this watch knows");
  const releases: ClaudeRelease[] = [];
  const retired: RetiredClaudeCandidate[] = [];
  for (const [capability, candidates] of Object.entries(capabilities.claudeCandidates ?? {})) {
    const incumbent = claudeAliasLeadOf(capabilities as CapabilityLadder, capability);
    const lead = incumbent === undefined ? undefined : familyVersion(incumbent);
    if (incumbent === undefined || lead === undefined) continue;
    const incumbentPrice = prices.get(claudeModelDisplayName(incumbent)!);
    if (incumbentPrice === undefined) throw new Error(`the pricing page has no row for ${incumbent}, which the fleet runs`);
    if (!lifecycle.some((row) => row.model === incumbent)) throw new Error(`the lifecycle page has no row for ${incumbent}, which the fleet runs`);
    const successor = lifecycle
      .flatMap((row) => {
        const parsed = row.state === "active" ? familyVersion(row.model) : undefined;
        return parsed && parsed.family === lead.family && newer(parsed.version, lead.version) && humanGatedFamily(row.model) === undefined
          ? [{ model: row.model, version: parsed.version }] : [];
      })
      .sort((a, b) => (newer(a.version, b.version) ? -1 : 1))[0];
    if (successor !== undefined) {
      const price = prices.get(claudeModelDisplayName(successor.model)!) ?? [];
      const decision: ClaudeReleaseDecision = price.length === 0 ? "wait" : noDearer(price, incumbentPrice) ? "trial" : "operator";
      const reason = decision === "wait" ? `${successor.model} is active and has no price row yet`
        : `${successor.model} costs ${priceText(price)}; ${incumbent} costs ${priceText(incumbentPrice)}`;
      releases.push({ model: successor.model, capability, incumbent, decision, reason, price, incumbentPrice });
    }
    for (const model of candidates) {
      const row = lifecycle.find((entry) => entry.model === model);
      if (row === undefined || (row.state !== "retired" && !(row.retiresOn !== undefined && row.retiresOn <= today))) continue;
      retired.push({ model, capability, retiredOn: row.retiresOn ?? null });
    }
  }
  const unknownStates = lifecycle.flatMap(({ model, stateText }) => (stateText === undefined ? [] : [{ model, stateText }]));
  return { releases, retired, ...(unknownStates.length > 0 ? { unknownStates } : {}) };
}

/** Read one public docs page: bounded in time and size, and refused unless it is markdown. */
export async function readClaudeDoc(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const response = await fetchImpl(url, { headers: { accept: "text/markdown" }, signal: AbortSignal.timeout(CLAUDE_DOC_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`${url} returned no body`);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    bytes += part.value.byteLength;
    if (bytes > MAX_CLAUDE_DOC_BYTES) {
      await reader.cancel();
      throw new Error(`${url} exceeds ${MAX_CLAUDE_DOC_BYTES} bytes`);
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The last measured reading, or undefined when none was written yet. A torn file is no reading. */
export function readClaudeReleaseState(statePath: string): (ClaudeReleaseReading & { asked: string[] }) | undefined {
  try {
    const value = JSON.parse(readFileSync(statePath, "utf8")) as ClaudeReleaseReading & { asked?: string[] };
    return value?.status === "measured" && Array.isArray(value.releases) && Array.isArray(value.retired)
      ? { ...value, asked: Array.isArray(value.asked) ? value.asked : [] } : undefined;
  } catch {
    // No reading: the next measured read writes the file again, and an undelivered ask is raised again.
    return undefined;
  }
}

export interface ClaudeReleaseWatchOptions {
  /** The checkout whose mounts table names the routed Claude models. */
  checkoutRoot: string;
  statePath: string;
  clock?: Clock;
  /** The successor watch's own steps carry these rows, so every reader of one catalog reads the other. */
  ledger: (row: { step: string; [key: string]: unknown }) => void;
  /** Raise one durable ask for a dearer successor; null means it was not delivered and is raised again next time. */
  alert?: (alert: SuccessorAlert) => string | null | Promise<string | null>;
  readDoc?: (url: string) => Promise<string>;
}

const nextStepFor = (release: ClaudeRelease): string =>
  release.decision === "trial" ? `trial ${release.model} against ${release.incumbent}`
    : release.decision === "wait" ? "wait for the vendor's price"
      : `decide whether to trial ${release.model}, which costs more than ${release.incumbent}`;

/** One daily pass: read, decide, ledger, ask once per dearer model, and keep the reading for the trial and prune steps. */
export async function watchClaudeReleases(opts: ClaudeReleaseWatchOptions): Promise<ClaudeReleaseReading> {
  const readAt = (opts.clock ?? systemClock).iso();
  const readDoc = opts.readDoc ?? ((url: string) => readClaudeDoc(url));
  let found: ReturnType<typeof classifyClaudeReleases>;
  try {
    const capabilities = loadMounts(mountsPath(opts.checkoutRoot)).capabilities;
    if (capabilities === undefined) throw new Error("the mounts table declares no capabilities");
    const [pricing, lifecycle] = await Promise.all([readDoc(CLAUDE_PRICING_URL), readDoc(CLAUDE_LIFECYCLE_URL)]);
    found = classifyClaudeReleases(capabilities, { pricing, lifecycle }, readAt.slice(0, 10));
  } catch (error) {
    const refusedReason = `Claude release read refused: ${String((error as Error)?.message ?? error)}`;
    opts.ledger({ step: "model.successor.refused", source: CLAUDE_DOCS_SOURCE, reason: refusedReason });
    return { status: "refused", readAt, releases: [], retired: [], refusedReason };
  }
  const asked = new Set(readClaudeReleaseState(opts.statePath)?.asked ?? []);
  for (const release of found.releases) {
    const next_step = nextStepFor(release);
    opts.ledger({ step: "model.successor.read", sources: [CLAUDE_DOCS_SOURCE], model: release.model, incumbent: release.incumbent,
      capability: release.capability, decision: release.decision, reason: release.reason, next_step });
    if (release.decision !== "operator" || asked.has(release.model) || !opts.alert) continue;
    const { family, version } = familyVersion(release.model)!;
    const issueUrl = await opts.alert({ key: `${release.model}:announced`, model: release.model, family, state: "announced",
      generation: version[0] + version[1] / 10, sources: [CLAUDE_DOCS_SOURCE], gated: false, actionable: true, nextStep: `${next_step} (${release.reason})` });
    if (issueUrl === null) continue;
    asked.add(release.model);
    opts.ledger({ step: "model.successor.alerted", model: release.model, state: "announced", issue_url: issueUrl });
  }
  for (const gone of found.retired) {
    opts.ledger({ step: "model.successor.read", sources: [CLAUDE_DOCS_SOURCE], model: gone.model, capability: gone.capability,
      state: "retired", retired_on: gone.retiredOn, next_step: "remove it from the routed candidates" });
  }
  for (const { model, stateText } of found.unknownStates ?? []) {
    opts.ledger({ step: "model.successor.read", sources: [CLAUDE_DOCS_SOURCE], model, state: "unknown", state_text: stateText,
      next_step: "teach the release watch this state word" });
  }
  if (found.releases.length === 0 && found.retired.length === 0) {
    opts.ledger({ step: "model.successor.read", sources: [CLAUDE_DOCS_SOURCE], successor_count: 0 });
  }
  const reading: ClaudeReleaseReading = { status: "measured", readAt, ...found };
  writeAtomic(opts.statePath, JSON.stringify({ ...reading, asked: [...asked].sort() }, null, 2) + "\n", { mode: 0o600 });
  return reading;
}

/** The measurement cadence's whole model watch: Anthropic's release pages, then the Azure and Codex catalogs. The Azure
 *  one also answers whether a model a task waits for has reached the account. */
export function buildModelReleaseWatch(ports: Pick<ClaudeReleaseWatchOptions, "checkoutRoot" | "clock" | "readDoc"> & { stateDir: string;
  readWanted?: () => Promise<WantedModel[] | undefined>; alertWanted?: WantedModelWatchOptions["alert"] }):
  (opts: SuccessorWatchOptions) => Promise<SuccessorWatchReading> {
  return async (opts) => {
    await watchClaudeReleases({
      checkoutRoot: ports.checkoutRoot, clock: ports.clock, readDoc: ports.readDoc, statePath: join(ports.stateDir, CLAUDE_RELEASE_STATE_FILENAME),
      ledger: opts.ledger ?? (() => {}), alert: opts.alert,
    });
    return watchSuccessorModels({ ...opts, onCashCatalog: (catalog) => watchWantedModels({
      catalog, statePath: join(ports.stateDir, WANTED_MODEL_STATE_FILENAME), clock: ports.clock, ledger: opts.ledger ?? (() => {}),
      readWanted: ports.readWanted ?? (() => readWantedModels(ports.stateDir)), alert: ports.alertWanted,
    }) });
  };
}
