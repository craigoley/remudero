/**
 * `repositories`: the repository portfolio across every instance in one view body (Phase 1 P1-08, design §3.4).
 *
 * It folds `GET /v1/repos/summary` and `/v1/i/<instance>/repos/summary` (#7926) into the read model. Each
 * instance's summary keeps that route's fields, error-rate definition, cash-vs-subscription split and
 * `not_computed` list, because it IS that route's computation (`repoSummarySync`). Only the ledger read
 * differs: the rows come from the instance's `repo_row` table and its `instance_heartbeat`, which the
 * ledger projector maintains exactly once per distinct row, instead of a per-process index over the rotations.
 *
 * Freshness follows #7928. A summary is recomputed on #7926's cadence (30 s after an input moves, else 60 s), well
 * inside #7928's five-minute bound, so it is stale only when its recompute failed: the last good summary stays,
 * marked stale with the reason. A stalled worker is the `ledger:<instance>` source's to report. Serve's main thread publishes each instance's route options to
 * `read-model/repositories-sources.json`, since the worker cannot resolve them from the registry itself.
 */
import { readFileSync, statSync } from "node:fs";
import { observeSelectedRegistrySync, type SelectedRegistryObserver } from "./selected-registry-consumers.js";
import { dirname, join } from "node:path";
import { fixedClock } from "./clock.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { writeAtomic } from "./fs-race-safe.js";
import { parseInstanceRegistry, type RegistryInstance } from "./instance-registry.js";
import { readOnMtimeChange, startSourcePublisher } from "./nav-badge-view.js";
import { loadPlanKeepingUnseenDependencies, PlanError, type Plan } from "./plan.js";
import { threadPlanPin, threadStrictPlan } from "./thread-plan.js";
import { serveBoardCatalogs, type BoardCatalogClient } from "./serve-plan-reload.js";
import { READ_MODEL_DIRNAME, readModelSidecarDir, type ReadModelDb } from "./read-model-db.js";
import {
  REPO_TELEMETRY_CACHE_TTL_MS,
  REPO_TELEMETRY_MIN_AGE_MS,
  REPO_TELEMETRY_WINDOW_MS,
  repoSummarySync,
  repoRegistryTextAt,
  type RepoDashboardOptions,
  type RepoDashboardResult,
  type RepoShadowFacts,
  type RepoSummaryFileReads,
} from "./repo-dashboard-route.js";
import type { RepoLedgerWatermark } from "./repo-ledger-index.js";
import type { ShadowLegacy } from "./view-shadow.js";
import type { ViewSource } from "./views.js";
import { createViewHoldBook, type ThreadHolds } from "./worker-heaps.js";
import { buildRepositoryEvidenceInventory, validateRepositoryEvidenceInventory, type RepositoryEvidenceInventory } from "./daily-progress-contract.js";

/** 2: each summary's `generated_at` left `data` for its `repositories:<instance>` source's `asOf`, so the ETag moves only with content. */
export const REPOSITORIES_VIEW_VERSION = 2;
export const REPOSITORIES_SOURCES_FILE = "repositories-sources.json";

/** The options each instance's summary route is built with, as serve's main thread resolved them. */
export type RepositoriesInstanceOptions = Pick<
  RepoDashboardOptions,
  "root" | "instanceRepository" | "repoRegistryPath" | "repoRegistryDigest" | "ownInstance" | "controlRoot" | "incidentsDir" | "ledgerPath" | "planPath"
>;

export interface RepositoriesSources {
  instances: Array<{ instanceId: string; evidenceRepository?: string; options: RepositoriesInstanceOptions }>;
  /** Optional on older publishers; missing means inventory has not been collected, never an empty measured set. */
  improvementEvidence?: RepositoryEvidenceInventory;
}

/** The console's RepoHealthStatus: how far a repository's figures can be trusted, worst first in {@link REPOSITORY_STATE_RANK}. */
export type RepositoryState = "verified" | "stale" | "unknown" | "unavailable";

export const REPOSITORY_STATE_RANK: Record<RepositoryState, number> = { unavailable: 0, stale: 1, unknown: 2, verified: 3 };

export interface RepositoriesProject {
  project: string;
  repos: Array<{ id: string; reponame: string; instanceId: string; state: RepositoryState }>;
  /** The first repository holding the project's worst state: where the operator should look. */
  worst: { state: RepositoryState; repoId: string; repoName: string };
}

/** An instance's summary route body without its clock stamp, which the instance's source carries instead. */
export type RepositoriesSummary = Omit<RepoDashboardResult, "generated_at">;

/** Drops the summary's `generated_at`: a clock stamp inside `data` would move the view's ETag on every recompute. */
export function unstampedSummary(summary: RepoDashboardResult): RepositoriesSummary {
  const { generated_at: _stamp, ...rest } = summary;
  return rest;
}

export interface RepositoriesData {
  instances: Array<{ instanceId: string; summary?: RepositoriesSummary; reason?: string }>;
  /** The console's groupRepoProjects, precomputed: registry projects in first-seen order. */
  projects: RepositoriesProject[];
  /** Why every repository is its own project: the registry naming projects could not be read. */
  projectsReason?: string;
  reason?: string;
}

/** Groups repositories by project in first-seen order and names each project's worst, as the console's /repos page does. */
export function groupRepositoryProjects(repos: ReadonlyArray<RepositoriesProject["repos"][number] & { project: string }>): RepositoriesProject[] {
  const byProject = new Map<string, RepositoriesProject["repos"]>();
  const seen = new Set<string>();
  for (const { project, ...repo } of repos) {
    if (seen.has(repo.id.toLowerCase())) continue;
    seen.add(repo.id.toLowerCase());
    byProject.set(project, [...(byProject.get(project) ?? []), repo]);
  }
  return [...byProject].map(([project, members]) => {
    const worst = members.reduce((a, b) => (REPOSITORY_STATE_RANK[b.state] < REPOSITORY_STATE_RANK[a.state] ? b : a));
    return { project, repos: members, worst: { state: worst.state, repoId: worst.id, repoName: worst.reponame } };
  });
}

function readRegistry(path: string, digest?: string): { instances: RegistryInstance[] } | { reason: string } {
  try {
    const text = repoRegistryTextAt(path, digest);
    if (text === undefined) return { reason: "the selected instance registry changed" };
    return { instances: parseInstanceRegistry(text).instances.filter((i) => i.live) };
  } catch (error) {
    return { reason: digest === undefined ? `the instance registry could not be parsed: ${(error as Error).message}` : "the selected instance registry is unreadable" };
  }
}

export function repositoriesSourcesPath(stateDir: string): string {
  return join(stateDir, READ_MODEL_DIRNAME, REPOSITORIES_SOURCES_FILE);
}

/** Writes the instances' route options whenever they change; returns whether it wrote. */
export function createRepositoriesSourcePublisher(opts: { stateDir: string; instances: () => RepositoriesSources["instances"] }): () => boolean {
  const path = repositoriesSourcesPath(opts.stateDir);
  let written: string | undefined;
  return () => {
    const instances = opts.instances();
    const inventory = validateRepositoryEvidenceInventory(buildRepositoryEvidenceInventory(instances));
    if (!inventory.ok) throw new TypeError(`invalid repository evidence inventory: ${inventory.reason}`);
    const text = JSON.stringify({ instances, improvementEvidence: inventory.value } satisfies RepositoriesSources);
    if (text === written) return false;
    writeAtomic(path, text);
    written = text;
    return true;
  };
}

export function startRepositoriesSourcePublisher(
  opts: Parameters<typeof createRepositoriesSourcePublisher>[0] & Parameters<typeof startSourcePublisher>[2],
): () => void {
  return startSourcePublisher(createRepositoriesSourcePublisher(opts), "read_model.repositories_sources_failed", opts);
}

function readSources(path: string): RepositoriesSources | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RepositoriesSources;
  } catch {
    // deliberate: an absent or half-written file reads as unpublished, and the view says so.
    return undefined;
  }
}

/** Each read model's parsed `repo_row` bodies by key: a row is written once (`INSERT OR IGNORE`), so its parse holds. */
const parsedRepoRows = new WeakMap<ReadModelDb, Map<string, Record<string, unknown>>>();

/** One instance's `repo_row` rows inside twice the window, plus its newest heartbeat as a `daemon.*` row:
 *  the shape `computeRepoTelemetrySync`'s `readLedger` seam takes. Only rows not parsed by the last read are parsed (E37).
 *  `read.through` is set to the greatest row identity returned: how far the projector had read. */
export function readRepoRows(db: ReadModelDb, nowMs: number, parse: (body: string) => Record<string, unknown> = JSON.parse, read: { through?: RepoLedgerWatermark } = {}): Array<Record<string, unknown>> {
  const since = nowMs - 2 * REPO_TELEMETRY_WINDOW_MS;
  const keyOf = (row: { ts_ms?: unknown; h?: unknown }): string => `${String(row.ts_ms)}:${String(row.h)}`;
  const keys = db.prepare("SELECT ts_ms, h FROM repo_row WHERE ts_ms >= ? ORDER BY ts_ms, h", { bigInts: true }).all(since).map(keyOf);
  const held = parsedRepoRows.get(db) ?? new Map<string, Record<string, unknown>>();
  const kept = new Map<string, Record<string, unknown>>();
  const listed = keys.every((key) => held.has(key))
    ? keys.map((key) => [key, held.get(key)!] as const)
    : db.prepare("SELECT ts_ms, h, body FROM repo_row WHERE ts_ms >= ? ORDER BY ts_ms, h", { bigInts: true }).all(since)
      .map((row) => [keyOf(row), held.get(keyOf(row)) ?? parse(String(row.body))] as const);
  const rows = listed.map(([key, row]) => (kept.set(key, row), row));
  const [tsMs, h] = listed.at(-1)?.[0].split(":") ?? [];
  if (h !== undefined) read.through = { tsMs: Number(tsMs), h };
  parsedRepoRows.set(db, kept);
  const beat = db.prepare("SELECT last_ms FROM instance_heartbeat WHERE k = 'daemon'").get();
  if (beat) rows.push({ ts: fixedClock(Number(beat.last_ms)).iso(), step: "daemon.heartbeat" });
  return rows;
}

interface InstanceSummary {
  /** The last attempt, successful or not. */
  atMs: number;
  generation: number;
  /** The instance was not installed at that attempt, so it was summarized as one with no ledger. */
  notInstalled: boolean;
  sourcesMtimeMs: number;
  catalogRevision?: string;
  summary?: RepoDashboardResult;
  reason?: string;
  /** Each own repository's shadow facts, by repository id. */
  shadow?: Record<string, RepoShadowFacts>;
  /** The plan the summary read, with its file stamp: legacy evaluates that one, not one filed since. */
  plan?: PlanRead;
  /** The registry, managed set, PAUSE/STOP markers and alerts the summary read: legacy replays them. */
  fileReads?: RepoSummaryFileReads;
  /** The greatest `repo_row` identity the summary read: legacy reads the ledger only through it. */
  through?: RepoLedgerWatermark;
  /** The summary was computed while the instance's projector was still catching up, so from a partial ledger. */
  partial?: true;
  /** No summary yet because the instance's projector has not ticked: the read model is still warming. */
  warming?: true;
  /** W1-T13457: the summary is the one the store committed before serve restarted; no recompute has succeeded since. */
  carried?: true;
}

/** W1-T13457: what a view's context offers to read its last committed body (read-model-worker.ts's `ReadModelViewContext.committed`). */
type CommittedReader = (view: string, key: string) => { version?: unknown; generatedAt?: unknown; sources?: unknown; data?: unknown } | undefined;

/**
 * W1-T13457: each instance's summary in the last committed `repositories` body, restamped with its
 * `repositories:<instance>` source's as-of, so a restarted worker starts from it instead of from nothing.
 */
export function committedRepositorySummaries(committed: CommittedReader | undefined): Map<string, RepoDashboardResult> {
  const carried = new Map<string, RepoDashboardResult>();
  const body = committed?.("repositories", "");
  if (body?.version !== REPOSITORIES_VIEW_VERSION) return carried;
  const data = body.data as Partial<RepositoriesData> | null | undefined;
  const sources = Array.isArray(body.sources) ? body.sources as ViewSource[] : [];
  for (const entry of Array.isArray(data?.instances) ? data.instances : []) {
    if (typeof entry?.instanceId !== "string" || entry.summary === null || typeof entry.summary !== "object" || !Array.isArray(entry.summary.repos)) continue;
    const asOf = sources.find((source) => source.name === `repositories:${entry.instanceId}`)?.asOf ?? (typeof body.generatedAt === "string" ? body.generatedAt : null);
    if (asOf === null) continue;
    carried.set(entry.instanceId, { ...entry.summary, generated_at: asOf } as RepoDashboardResult);
  }
  return carried;
}

type ShadowFactsByInstance = Record<string, Record<string, RepoShadowFacts>>;

/** A plan as one read loaded it, and the plan file's and `tasks.d`'s mtimes it was loaded at. */
type PlanRead = { plan: Plan; key: string };

const canonicalJson = (value: unknown): string => JSON.stringify(value);

/**
 * Pairs each side's shadow facts under their diff paths into `RepositoriesData`
 * (`instances[instanceId=…].summary.repos[id=…].<field>`). `errorrate` and `cost_7d` are derived from the
 * counts and sum they are computed from; a usage window's `percent_used` from the reading it is, `observed_at`.
 * `condition` and `reasons` are derived from the run counts only when
 * legacy's own signals, given the view's run counts, reproduce the view's exactly; otherwise they stay `real`.
 */
export function repositoriesShadowPairing(legacyFacts: ShadowFactsByInstance, viewFacts: ShadowFactsByInstance, view: RepositoriesData | undefined): Required<Pick<ShadowLegacy, "members" | "sums" | "latest" | "derived">> {
  const members: Record<string, { legacy: string[]; view: string[] }> = {};
  const sums: Record<string, { legacy: Array<[string, number]>; view: Array<[string, number]>; precision?: number }> = {};
  const latest: Record<string, { legacy: string | null; view: string | null }> = {};
  const derived: Record<string, string[]> = {};
  for (const instanceId of new Set([...Object.keys(legacyFacts), ...Object.keys(viewFacts)])) {
    for (const repoId of new Set([...Object.keys(legacyFacts[instanceId] ?? {}), ...Object.keys(viewFacts[instanceId] ?? {})])) {
      const l = legacyFacts[instanceId]?.[repoId];
      const v = viewFacts[instanceId]?.[repoId];
      const base = `instances[instanceId=${instanceId}].summary.repos[id=${repoId}]`;
      for (const k of new Set([...Object.keys(l?.counts ?? {}), ...Object.keys(v?.counts ?? {})])) members[`${base}.${k}`] = { legacy: l?.counts[k] ?? [], view: v?.counts[k] ?? [] };
      for (const k of new Set([...Object.keys(l?.sums ?? {}), ...Object.keys(v?.sums ?? {})])) {
        const precision = (l ?? v)!.sums[k]?.precision;
        sums[`${base}.${k}`] = { legacy: l?.sums[k]?.rows ?? [], view: v?.sums[k]?.rows ?? [], ...(precision !== undefined ? { precision } : {}) };
      }
      latest[`${base}.health.last_run`] = { legacy: l?.lastRun ?? null, view: v?.lastRun ?? null };
      const runs = [`${base}.health.runs7d.succeeded`, `${base}.health.runs7d.failed`];
      derived[`${base}.health.errorrate`] = runs;
      derived[`${base}.telemetry.cost_7d`] = [`${base}.telemetry.cash_usd_7d`];
      const shown = view?.instances.find((i) => i.instanceId === instanceId)?.summary?.repos.find((r) => r.id === repoId)?.health;
      const again = shown?.runs7d && l?.condition ? l.condition(shown.runs7d) : undefined;
      if (again && again.condition === shown!.condition && canonicalJson(again.reasons) === canonicalJson(shown!.reasons)) {
        derived[`${base}.health.condition`] = runs;
        derived[`${base}.health.reasons`] = runs;
      }
    }
  }
  for (const { instanceId, summary } of view?.instances ?? []) {
    for (const repo of summary?.repos ?? []) {
      repo.telemetry?.subscription?.windows.forEach((_, i) => {
        const at = `instances[instanceId=${instanceId}].summary.repos[id=${repo.id}].telemetry.subscription.windows[${i}]`;
        derived[`${at}.percent_used`] = [`${at}.observed_at`];
      });
    }
  }
  return { members, sums, latest, derived };
}

/**
 * `repositories`' legacy side: each instance's #7926 summary over its own ledger read, with its shadow facts.
 * `at` names the instant each instance's seven-day window is evaluated at: the view's own summary instant,
 * so a row entering or leaving the window between the two reads is in both windows or in neither.
 */
export function legacyRepositories(
  sourcesPath: string,
  nowMs: number,
  at: (instanceId: string) => number = () => nowMs,
  planOf: (instanceId: string) => Plan | undefined = () => undefined,
  /** The sources file, each instance's file reads and the portfolio's registry read the view's body was built from. */
  paired: {
    sources?: RepositoriesSources; readsOf?: (instanceId: string) => RepoSummaryFileReads | undefined; registry?: { read: ReturnType<typeof readRegistry> | undefined };
    /** How far each instance's projector had read when its summary read the rows: a row it had not read is in neither side. */
    throughOf?: (instanceId: string) => RepoLedgerWatermark | undefined;
  } = {},
): ShadowLegacy & { facts: ShadowFactsByInstance } | undefined {
  let published: RepositoriesSources;
  try {
    published = paired.sources ?? JSON.parse(readFileSync(sourcesPath, "utf8")) as RepositoriesSources;
  } catch {
    // deliberate: no published sources means no legacy side to compare; the sample is skipped, not a diff.
    return undefined;
  }
  const facts: ShadowFactsByInstance = {};
  const instants: number[] = [];
  const instances: RepositoriesData["instances"] = published.instances.map(({ instanceId, options }) => {
    instants.push(at(instanceId));
    const plan = planOf(instanceId);
    const fileReads = paired.readsOf?.(instanceId);
    const through = paired.throughOf?.(instanceId);
    const outcome = repoSummarySync({ ...options, shadowMembers: true, ...(plan ? { readPlan: () => plan } : {}), ...(fileReads ? { fileReads } : {}), ...(through ? { ledgerThrough: through } : {}) }, instants.at(-1)!);
    if (!outcome.ok) return { instanceId, reason: outcome.reason };
    facts[instanceId] = outcome.shadow ?? {};
    return { instanceId, summary: unstampedSummary(outcome.summary) };
  });
  const registry = paired.registry;
  const data: RepositoriesData = { instances, ...repositoriesPortfolio(published, { instances }, registry ? () => registry.read : undefined) };
  return { data, asOfMs: instants.length > 0 ? Math.max(...instants) : nowMs, facts };
}

/**
 * Each instance's strict plan read, held for the plan's stamp. W1-T15657: a read that THROWS is held for its stamp
 * too and thrown again from the memo. Holding only a parsed plan left a failing one never fresh, so every stepped
 * prepare pass read it again and ended before summarizing it (Azure host 2026-12-02: 0.73 cores, no body for an hour).
 * W1-T15661: `resolveAgainst` names the public plan (core's). Another instance's plan resolves its depends_on against
 * itself plus that plan, as the release path composes them (an ops task may depend on a core task by design), and its
 * stamp carries the public plan's stamp too. An id neither plan holds is still refused.
 * W1-T19032: the Workstreams view reads its plans here too, with `io` for its own stamp and quarantining loads. When only the
 * public plan moved, the instance's held parse is checked again and not parsed again.
 */
export function planReader(io: {
  stamp?: (path: string) => string;
  /** Reads a plan whose every depends_on is its own. */
  own?: (path: string) => Plan;
  /** Reads a plan and keeps each depends_on id that it does not hold. */
  keepingUnseen?: (path: string) => Plan;
} = {}): {
  read: (path: string) => Plan; held: (path: string) => PlanRead | undefined; fresh: (path: string) => boolean;
  resolveAgainst: (publicPath: string | undefined) => void;
} {
  const memo = new Map<string, { stamp: string; plan: Plan; error?: undefined } | { stamp: string; plan?: undefined; error: unknown }>();
  const unresolved = new Map<string, { stamp: string; plan: Plan }>();
  let publicPath: string | undefined;
  const own = io.own ?? threadStrictPlan;
  const keepingUnseen = io.keepingUnseen ?? ((path: string) => loadPlanKeepingUnseenDependencies(path, () => true));
  const ownStamp = io.stamp ?? ((path: string): string => threadPlanPin(path) + [path, join(dirname(path), "tasks.d")].map((p) => {
    try {
      return String(statSync(p).mtimeMs);
    } catch {
      // deliberate: an absent tasks.d is part of the stamp; loadPlan reports an unreadable plan itself.
      return "absent";
    }
  }).join("|"));
  const composed = (path: string): boolean => publicPath !== undefined && path !== publicPath;
  const stampOf = (path: string): string => composed(path) ? `${ownStamp(path)}+${ownStamp(publicPath!)}` : ownStamp(path);
  const readUnresolved = (path: string): Plan => {
    const stamp = ownStamp(path), hit = unresolved.get(path);
    if (hit?.stamp === stamp) return hit.plan;
    const plan = keepingUnseen(path);
    unresolved.set(path, { stamp, plan });
    return plan;
  };
  const read = (path: string): Plan => {
    const stamp = stampOf(path);
    const hit = memo.get(path);
    if (hit?.stamp === stamp) {
      if (hit.plan === undefined) throw hit.error;
      return hit.plan;
    }
    let plan: Plan;
    try {
      plan = composed(path) ? planResolvedAgainst(readUnresolved(path), () => read(publicPath!)) : own(path);
    } catch (error) {
      memo.set(path, { stamp, error });
      throw error;
    }
    memo.set(path, { stamp, plan });
    return plan;
  };
  return {
    read,
    held: (path) => {
      const hit = memo.get(path);
      return hit?.plan === undefined ? undefined : { plan: hit.plan, key: hit.stamp };
    },
    fresh: (path) => memo.get(path)?.stamp === stampOf(path),
    resolveAgainst: (path) => { publicPath = path; },
  };
}

/** W1-T15661: `plan`, refused as loadPlan refuses it unless `publicPlan`, read only if it is needed, holds each depends_on that `plan` does not. */
function planResolvedAgainst(plan: Plan, publicPlan: () => Plan): Plan {
  for (const task of plan.tasks) {
    for (const dep of task.depends_on) {
      if (!plan.byId.has(dep) && !publicPlan().byId.has(dep)) throw new PlanError(`task ${task.id}: depends_on unknown task '${dep}'`);
    }
  }
  return plan;
}

/** The public plan another instance's depends_on may name: the instance serve itself runs (it has no instanceRepository). */
function publicPlanPath(sources: RepositoriesSources): string | undefined {
  const own = sources.instances.find(({ options }) => options.ownInstance !== undefined && options.instanceRepository === undefined)?.options;
  return own === undefined ? undefined : own.planPath ?? join(own.root, "plan", "tasks.yaml");
}

/** `repositories` materialized by the read-model worker; `ledgerSource` is the worker's own, passed in. */
export function createRepositoriesReadModelView<S extends { instance: string; tickedAt?: number; notInstalled?: true; generation: number; catchUp?: unknown }>(ledgerSource: (state: S, now: number) => ViewSource, selectedRegistryObserver?: SelectedRegistryObserver, catalogs?: BoardCatalogClient): {
  name: string;
  version: number;
  prepare(ctx: { now: number; instances: ReadonlyArray<{ state: S; db?: ReadModelDb }>; committed?: CommittedReader }, more: () => boolean): boolean;
  materialize(ctx: { now: number; instances: ReadonlyArray<{ state: S; db?: ReadModelDb }>; committed?: CommittedReader }): Array<{ key: string; data: RepositoriesData; sources: ViewSource[] }>;
  inputsFingerprint(ctx: { now: number; instances: ReadonlyArray<{ state: S; db?: ReadModelDb }> }): string | undefined;
  legacy(key: string, now: number, data: unknown): ShadowLegacy | undefined;
  heldSizes(): ThreadHolds;
} {
  const holds = createViewHoldBook();
  const sourcesFile = readOnMtimeChange(readSources);
  const registryFile = readOnMtimeChange(readRegistry);
  const computed = new Map<string, InstanceSummary>();
  /**
   * W1-T14888: the instant the prepare cycle in progress began, and the last completed one's. A cycle refreshes each
   * instance at most once, so it ends: before this an instance refreshed early in a stepped cycle fell due again 30 s
   * later (its generation moves every tick) and was refreshed again before the last one was reached. MEASURED on the
   * Azure host 2026-11-24 15Z to 11-25 23Z: under load the cycle outran that 30 s, prepare never returned ready, and
   * the heavy lane spent 0.55 cores rebuilding an unread view, with 0 to 6 completed builds an hour.
   */
  let cycleFrom: number | undefined;
  let preparedFrom: number | undefined;
  const refreshedSince = (instanceId: string, from: number | undefined): boolean =>
    from !== undefined && (computed.get(instanceId)?.atMs ?? Number.NEGATIVE_INFINITY) >= from;
  /** W1-T13457: the last committed body's summaries, read once from the first context that can read the store. */
  let carried: Map<string, RepoDashboardResult> | undefined;
  const carriedFrom = (committed: CommittedReader | undefined): Map<string, RepoDashboardResult> | undefined =>
    carried ?? (committed ? (carried = committedRepositorySummaries(committed)) : undefined);
  const plans = planReader();
  /** Each published body's per-instance summary instant, shadow facts and plan, keyed by the very `data` it published. */
  type Pair = {
    at: Record<string, number>; facts: ShadowFactsByInstance; plans: Record<string, PlanRead>;
    sources: RepositoriesSources; reads: Record<string, RepoSummaryFileReads>; registry?: { read: ReturnType<typeof readRegistry> | undefined };
    through: Record<string, RepoLedgerWatermark>;
  };
  const shown = new WeakMap<RepositoriesData, Pair>();
  let sourcesPath: string | undefined;
  type Slot = { state: S; db?: ReadModelDb } | undefined;
  const catalogRevision = (options: RepositoriesInstanceOptions): string => {
    const root = dirname(options.ledgerPath ?? join(options.root, "state", LEDGER_FILENAME));
    if (catalogs) return catalogs.revision(root);
    const plan = plans.held(options.planPath ?? join(options.root, "plan", "tasks.yaml"))?.plan;
    return (plan && serveBoardCatalogs({ plan, ledgerPath: join(root, LEDGER_FILENAME) })?.observedAt) ?? "off";
  };
  /** Catalog revisions invalidate immediately; ledger changes retain the summary cadence. */
  const due = (instanceId: string, slot: Slot, options: RepositoriesInstanceOptions, sourcesMtimeMs: number, now: number): boolean => {
    const prior = computed.get(instanceId);
    if (!prior || prior.notInstalled !== (slot?.state.notInstalled ?? false)) return true;
    if (prior.catalogRevision !== catalogRevision(options)) return true;
    const ageMs = now - prior.atMs;
    const moved = prior.generation !== (slot?.state.generation ?? -1) || prior.sourcesMtimeMs !== sourcesMtimeMs;
    return ageMs >= REPO_TELEMETRY_CACHE_TTL_MS || (moved && ageMs >= REPO_TELEMETRY_MIN_AGE_MS);
  };
  const refresh = (instanceId: string, slot: Slot, options: RepositoriesInstanceOptions, sourcesMtimeMs: number, now: number, committed?: CommittedReader): void => {
    // W1-T13457: an instance this run has not summarized yet starts from the summary committed before the restart.
    const kept = slot === undefined ? undefined : carriedFrom(committed)?.get(instanceId);
    const prior = computed.get(instanceId) ?? (kept ? { atMs: Number.NEGATIVE_INFINITY, generation: -1, notInstalled: false, sourcesMtimeMs: -1, summary: kept, carried: true as const } : undefined);
    const generation = slot?.state.generation ?? -1;
    const notInstalled = slot?.state.notInstalled ?? false;
    let read: PlanRead | undefined;
    const next = summarize(slot, options, now, (path) => {
      const publicPlan = plans.read(path);
      const ledgerPath = options.ledgerPath ?? join(options.root, "state", LEDGER_FILENAME);
      const catalog = catalogs ? catalogs.current(publicPlan, dirname(ledgerPath)) : serveBoardCatalogs({ plan: publicPlan, ledgerPath });
      if (catalog?.outcome === "unreadable") throw new Error(`task catalog unavailable: ${catalog.reason}`);
      const plan = catalog?.plan ?? publicPlan;
      read = { plan, key: `${plans.held(path)!.key}:${catalogRevision(options)}` };
      return plan;
    });
    const revision = catalogRevision(options);
    const partial = slot?.state.catchUp !== undefined ? { partial: true as const } : {};
    // A slot is an instance the worker is configured to project, so one with no store open or no tick yet is warming;
    // an instance with no slot at all is structurally unprojected and compared (2026-10-02 23:14Z, after a serve handoff).
    const warming = slot !== undefined && (slot.db === undefined || slot.state.tickedAt === undefined) ? { warming: true as const } : {};
    computed.set(instanceId, next.summary
      ? { atMs: now, generation, notInstalled, sourcesMtimeMs, catalogRevision: revision, summary: next.summary, ...(next.shadow ? { shadow: next.shadow } : {}), ...(read ? { plan: read } : {}), ...(next.fileReads ? { fileReads: next.fileReads } : {}),
        ...(next.through ? { through: next.through } : {}), ...partial }
      : { atMs: now, generation, notInstalled, sourcesMtimeMs, catalogRevision: revision, reason: next.reason, ...warming, ...(prior?.summary ? { summary: prior.summary, ...(prior.shadow ? { shadow: prior.shadow } : {}), ...(prior.plan ? { plan: prior.plan } : {}),
        ...(prior.fileReads ? { fileReads: prior.fileReads } : {}), ...(prior.through ? { through: prior.through } : {}), ...(prior.partial ? { partial: true as const } : {}),
        ...(prior.carried ? { carried: true as const } : {}) } : {}) });
  };
  const published = (instances: ReadonlyArray<{ db?: ReadModelDb }>): { path: string; sources?: RepositoriesSources } | undefined => {
    const dbPath = instances.find((slot) => slot.db)?.db?.path;
    if (dbPath === undefined) return undefined;
    sourcesPath = join(readModelSidecarDir(dirname(dbPath)), REPOSITORIES_SOURCES_FILE);
    const sources = sourcesFile(sourcesPath);
    if (sources) plans.resolveAgainst(publicPlanPath(sources));
    return { path: sourcesPath, sources };
  };
  return {
    name: "repositories",
    version: REPOSITORIES_VIEW_VERSION,
    heldSizes: () => {
      if (computed.size) holds.unsized("repositories:computed", computed.size, "summaries alias plans, shadow facts and file reads; exclusive bytes unavailable", "keys");
      if (sourcesPath) {
        holds.unsized("repositories:sources-reader", 1, "mtime reader closure holds published source options", "container");
        holds.unsized("repositories:registry-reader", 1, "mtime reader closure may retain the shared registry", "container");
        holds.unsized("repositories:plan-reader", 1, "reader closure retains shared parsed plans", "container");
        holds.unsized("repositories:parsed-repo-rows", 1, "module WeakMap of DB-keyed parsed row caches; live keys and exclusive bytes unavailable", "container");
        holds.unsized("repositories:shown", 1, "one WeakMap of paired bodies; live key count and retained bytes unavailable", "container");
      }
      return holds.read();
    },
    /** The shadow comparator's legacy side, its facts paired with this view's own summaries' facts. */
    legacy(_key, now, data) {
      const pair = shown.get(data as RepositoriesData);
      const legacy = sourcesPath === undefined || pair === undefined
        ? undefined
        : legacyRepositories(sourcesPath, now, (instanceId) => pair.at[instanceId] ?? now, (instanceId) => pair.plans[instanceId]?.plan,
          { sources: pair.sources, readsOf: (instanceId) => pair.reads[instanceId], throughOf: (instanceId) => pair.through[instanceId], ...(pair.registry ? { registry: pair.registry } : {}) });
      if (!legacy) return undefined;
      const control = Object.entries(pair!.reads).flatMap(([instanceId, read]) => (read.control ? [[instanceId, read.control.stopped ? "stopped" : read.control.paused ? "paused" : "running"]] : []));
      const through = Object.fromEntries(Object.entries(pair!.through).map(([instanceId, w]) => [instanceId, `${fixedClock(w.tsMs).iso()}#${w.h}`]));
      const inputs = { plan: Object.fromEntries(Object.entries(pair!.plans).map(([instanceId, read]) => [instanceId, read.key])), control: Object.fromEntries(control), through };
      return { data: legacy.data, asOfMs: legacy.asOfMs, inputs, ...repositoriesShadowPairing(legacy.facts, pair!.facts, data as RepositoriesData) };
    },
    /** Each due instance's plan read and summary, one step each, so a cold build is never one unit. */
    prepare: (ctx, more) => {
      const { now, instances } = ctx;
      const at = published(instances);
      if (at?.sources === undefined) return true;
      const sourcesMtimeMs = statSync(at.path).mtimeMs;
      const from = (cycleFrom ??= now);
      for (const { instanceId, options } of at.sources.instances) {
        const slot = instances.find((candidate) => candidate.state.instance === instanceId);
        if (refreshedSince(instanceId, from) || !due(instanceId, slot, options, sourcesMtimeMs, now)) continue;
        const planPath = options.planPath ?? join(options.root, "plan", "tasks.yaml");
        if (slot?.db !== undefined && slot.state.tickedAt !== undefined && !plans.fresh(planPath)) {
          if (!more()) return false;
          try {
            plans.read(planPath);
          } catch {
            // deliberate: the summary step reads the plan again and turns this failure into the instance's reason.
          }
        }
        if (!more()) return false;
        refresh(instanceId, slot, options, sourcesMtimeMs, now, ctx.committed);
      }
      preparedFrom = from;
      cycleFrom = undefined;
      return true;
    },
    /**
     * W1-T13654: what the body below is built from once `prepare` has run. Between recomputes the body is a pure function
     * of each instance's held summary (changed only by `refresh`, which stamps `atMs`), the published sources file and
     * the registry file. Serve reads this view about every 2 s while a Console is open (293 builds in 10 min on
     * 2026-11-18, 14 s of heavy-lane CPU), so an unchanged portfolio is skipped instead of rebuilt.
     */
    inputsFingerprint: ({ instances }) => {
      const at = published(instances);
      if (at?.sources === undefined) return undefined;
      const registryPath = at.sources.instances.find((i) => i.options.repoRegistryPath)?.options.repoRegistryPath;
      const held = at.sources.instances.map(({ instanceId }) => {
        const current = computed.get(instanceId);
        const slot = instances.find((candidate) => candidate.state.instance === instanceId);
        return [instanceId, current?.atMs ?? null, slot !== undefined, slot?.db !== undefined, slot?.state.tickedAt !== undefined, slot?.state.catchUp !== undefined];
      });
      return JSON.stringify([fileIdentity(at.path), registryPath === undefined ? null : fileIdentity(registryPath), held]);
    },
    materialize: ({ now, instances, committed }) => observeSelectedRegistrySync(selectedRegistryObserver, "repositories-view",
      { instanceName: instances.length === 1 ? instances[0]!.state.instance : undefined }, () => {
      const at = published(instances);
      if (at === undefined) return [];
      if (at.sources === undefined) {
        const reason = "serve has not published the repository sources yet";
        // W1-T13457: an empty list never replaces committed summaries: the committed portfolio is kept, stale, and says why.
        const last = (carriedFrom(committed)?.size ?? 0) > 0 ? committed?.("repositories", "") : undefined;
        if (last) return [{ key: "", data: { ...(last.data as RepositoriesData), reason },
          sources: (last.sources as ViewSource[]).map((source) => ({ ...source, state: source.state === "fresh" ? "stale" as const : source.state, phase: "warming" as const, reason })) }];
        return [{ key: "", data: { instances: [], projects: [], reason }, sources: [] }];
      }
      const sourcesMtimeMs = statSync(at.path).mtimeMs;
      const sources: ViewSource[] = [];
      const data: RepositoriesData = { instances: [], projects: [] };
      const pair: Pair = { at: {}, facts: {}, plans: {}, sources: at.sources, reads: {}, through: {} };
      for (const { instanceId, options } of at.sources.instances) {
        const slot = instances.find((candidate) => candidate.state.instance === instanceId);
        if (slot) sources.push(ledgerSource(slot.state, now));
        if (!refreshedSince(instanceId, preparedFrom) && due(instanceId, slot, options, sourcesMtimeMs, now)) refresh(instanceId, slot, options, sourcesMtimeMs, now, committed);
        const current = computed.get(instanceId)!;
        if (current.summary) pair.at[instanceId] = Date.parse(current.summary.generated_at);
        pair.facts[instanceId] = current.shadow ?? {};
        if (current.plan) pair.plans[instanceId] = current.plan;
        if (current.fileReads) pair.reads[instanceId] = current.fileReads;
        if (current.through) pair.through[instanceId] = current.through;
        sources.push(summarySource(instanceId, current));
        data.instances.push({ instanceId, ...(current.summary ? { summary: unstampedSummary(current.summary) } : {}), ...(current.reason ? { reason: current.reason } : {}) });
      }
      Object.assign(data, repositoriesPortfolio(at.sources, data, (path, digest) => (pair.registry = { read: digest === undefined ? registryFile(path) : readRegistry(path, digest) }).read));
      // A carried summary has no shadow facts or reads of this run's to pair: its body is not sampled.
      const carrying = at.sources.instances.some(({ instanceId }) => computed.get(instanceId)?.carried === true);
      if (!carrying) shown.set(data, pair);
      return [{ key: "", data, sources }];
    }),
  };
}

/** A file's identity for a fingerprint: device, inode, size and mtime, or null when it is absent. */
function fileIdentity(path: string): string[] | null {
  try {
    const st = statSync(path, { bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs].map(String);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The registry core's summary route reads names each instance's project and repository. */
export function repositoriesPortfolio(
  published: RepositoriesSources,
  data: Pick<RepositoriesData, "instances">,
  registryFile?: (path: string, digest?: string) => ReturnType<typeof readRegistry> | undefined,
): Pick<RepositoriesData, "projects" | "projectsReason"> {
  const registryOptions = published.instances.find((i) => i.options.repoRegistryPath)?.options;
  const path = registryOptions?.repoRegistryPath;
  const digest = registryOptions?.repoRegistryDigest;
  const read = registryFile ?? (digest === undefined ? readOnMtimeChange(readRegistry) : readRegistry);
  const registry = path === undefined ? { reason: "no instance names a registry" } :
    read(path, digest) ?? { reason: digest === undefined ? `the instance registry ${path} is unreadable` : "the selected instance registry is unreadable" };
  const rows = "instances" in registry ? registry.instances : [];
  const projectOf = new Map(rows.map((i) => [i.repo.toLowerCase(), i.project]));
  const repoOf = new Map(rows.map((i) => [i.name, i.repo]));
  const repos = data.instances.flatMap(({ instanceId, summary, reason }) => {
    const entries = summary?.repos.map((r) => ({ id: r.id, reponame: r.reponame, instanceId,
      state: (reason ? "stale" : r.health.status === "verified" ? "verified" : "unknown") as RepositoryState }));
    if (entries && (entries.length > 0 || summary!.registry?.state !== "unavailable")) return entries;
    const options = published.instances.find((i) => i.instanceId === instanceId)!.options;
    const id = options.instanceRepository ? `${options.instanceRepository.owner}/${options.instanceRepository.repo}` : repoOf.get(instanceId) ?? instanceId;
    return [{ id, reponame: id.split("/").pop()!, instanceId, state: "unavailable" as const }];
  });
  const projects = groupRepositoryProjects(repos.map((r) => ({ ...r, project: projectOf.get(r.id.toLowerCase()) ?? r.reponame })));
  return { projects, ...("reason" in registry ? { projectsReason: registry.reason } : {}) };
}

function summarize(
  slot: { state: { tickedAt?: number; notInstalled?: true }; db?: ReadModelDb } | undefined,
  options: RepositoriesInstanceOptions,
  now: number,
  readPlan: (path: string) => Plan,
): { summary?: RepoDashboardResult; reason?: string; shadow?: Record<string, RepoShadowFacts>; fileReads?: RepoSummaryFileReads; through?: RepoLedgerWatermark } {
  if (slot === undefined) return { reason: "the read model does not project this instance" };
  // W1-T18976: an instance that is not installed has no ledger row on either side, so its summary is the one
  // the route gives a ledger that is absent.
  const { notInstalled } = slot.state;
  if (slot.db === undefined && !notInstalled) return { reason: "the read model has not opened this instance's store yet" };
  if (slot.state.tickedAt === undefined && !notInstalled) return { reason: "the read model has not projected this instance's ledger yet" };
  const db = slot.db;
  let rows: Array<Record<string, unknown>>;
  const read: { through?: RepoLedgerWatermark } = {};
  try {
    rows = db === undefined || notInstalled ? Object.assign([], { present: false }) : readRepoRows(db, now, undefined, read);
  } catch (error) {
    return { reason: `repository rows unreadable: ${(error as Error).message}` };
  }
  const outcome = repoSummarySync({ ...options, readLedger: () => rows, readPlan, shadowMembers: true }, now);
  return outcome.ok ? { summary: outcome.summary, ...(outcome.shadow ? { shadow: outcome.shadow } : {}), fileReads: outcome.fileReads, ...(read.through ? { through: read.through } : {}) } : { reason: outcome.reason };
}

/** Absent until the first summary, catching up while it was computed from a partial ledger, stale while the last recompute failed (#7928), else fresh; warming while a configured instance's store is unopened or unticked. */
function summarySource(instanceId: string, current: InstanceSummary): ViewSource {
  const name = `repositories:${instanceId}`;
  const asOf = current.summary?.generated_at ?? null;
  if (current.summary === undefined) return { name, asOf, state: "unavailable", reason: current.reason, ...(current.warming ? { phase: "warming" as const } : {}) };
  if (current.partial) return { name, asOf, state: "stale", phase: "catching_up", reason: "computed while the ledger projector was catching up" };
  if (current.carried) return { name, asOf, state: "stale", phase: "warming", reason: `showing the summary committed before serve restarted${current.reason ? `; ${current.reason}` : ""}` };
  if (current.reason) return { name, asOf, state: "stale", reason: current.reason, ...(current.warming ? { phase: "warming" as const } : {}) };
  return { name, asOf, state: "fresh" };
}
