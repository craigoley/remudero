/** Repository-scoped cached PR evidence. Never infer a merge or green check from a worker verdict.
 * Falsifiers: test/repository-flow.test.ts and test/repository-flow-cached-wiring.test.ts. */
import { z } from "zod";
import { createBoardSnapshotReader, readOpenBoardSnapshot } from "./board-snapshot-cache.js";
import { fingerprintLedgerLine, openLedgerUnion } from "./ledger-union.js";
import { buildBatchedGithub, debunkedTrailerUrls, taskIdFromRunBranch } from "./status.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import type { BoardPrRest } from "./open-prs-rest.js";
import { ANALYTICS_REFRESH_INTERVAL_MS, ANALYTICS_REFRESH_TIMEOUT_MS } from "./analytics-route.js";
import { projectRepairCostContext } from "./repair-cost-evidence.js";
import { backlogSample, flowStamp, readRepositoryFlowHistory, type CheckedHead } from "./repository-flow-history.js";
import { repositoryFlowPublication } from "./pr-open.js";
import { notionalSpendUsd, spendAmountUsd, spendRoleOf, SPEND_STEP_ROLES } from "./spend-rows.js";
import { parsePrefixedTaskId } from "./task-id-reservation.js";

export const REPOSITORY_FLOW_VERSION = "repository-flow-v1";
/** BACKSTOP: optional graph evidence leaves room for existing Analytics in the same response. */
export const REPOSITORY_FLOW_MAX_BYTES = 64 * 1024;
/** BACKSTOP: reserve remaining view space for ordinary metrics, sources and gardener costs. */
export const REPOSITORY_FLOW_FLEET_MAX_BYTES = 256 * 1024;
/** BACKSTOP: the board's own complete-cache limit, not a cap on displayed link counts. */
const MAX_PRS = 100000;
/** BACKSTOP: exact receipt replay accounting is bounded separately from the compact public DTO. */
const MAX_REPAIR_IDENTITIES = 65536;
/** BACKSTOP: one quality graph leaves room for other cached Analytics data. */
const MAX_QUALITY_GRAPH_BYTES = 16 * 1024;
const DAY_MS = 86400000;
/** PRIMARY CONTROL: graph completeness uses the existing Analytics refresh freshness bound. */
const PR_SOURCE_FRESH_MS = 2 * ANALYTICS_REFRESH_INTERVAL_MS + ANALYTICS_REFRESH_TIMEOUT_MS;
const reasonNames = ["code", "flake", "infrastructure", "conflict", "unknown"] as const;
const unknowns = {
  firstPass: "initial-head and required-check policy evidence not collected",
  repairLatency: "required-current-head recovery evidence not collected",
  backlog: "historical daily backlog observations not collected",
  efficiency: "delivered-work price and token attribution evidence not collected",
} as const;
const stamp = flowStamp;
const nullableCount = z.number().int().nonnegative().nullable();
const nullableMs = z.number().nonnegative().finite().nullable();
const bucketSchema = z.strictObject({ date: z.string().regex(/^\d{4}-\d\d-\d\d$/), opened: nullableCount,
  merged: nullableCount, deliveredTasks: nullableCount, repairedPrs: nullableCount, repairRounds: nullableCount });
const summarySchema = z.strictObject({ opened: nullableCount, merged: nullableCount, deliveredTasks: nullableCount,
  repairedPrs: nullableCount, repairRounds: nullableCount,
  repairReasons: z.strictObject({ code: nullableCount, flake: nullableCount, infrastructure: nullableCount,
    conflict: nullableCount, unknown: nullableCount }),
  mergeLatency: z.strictObject({ unit: z.literal("ms"), samples: z.number().int().nonnegative(),
    p50Ms: nullableMs, p90Ms: nullableMs, missingCreatedAt: z.number().int().nonnegative() }),
  openAge: z.strictObject({ unit: z.literal("ms"), censored: z.literal(true), asOf: stamp.nullable(), samples: z.number().int().nonnegative(),
    oldestMs: nullableMs, missingCreatedAt: z.number().int().nonnegative() }) });
const count = z.number().int().nonnegative();
const sourceIssue = z.enum(["missing_source", "invalid_source", "over_budget", "write_failed"]);
const firstPass = z.strictObject({
  reason: z.literal("missing_initial_head_evidence"), cohort: count, open: count,
  coverage: z.enum(["complete", "observed", "unknown"]), eligible: count, passing: count, unknown: count,
});
const repairLatency = z.strictObject({
  reason: sourceIssue.nullable(), observedAt: stamp.nullable(), samples: count, censored: count, openCensored: count,
  p50Ms: nullableMs, p90Ms: nullableMs, withExactRound: count,
});
const backlog = z.strictObject({ reason: sourceIssue.nullable(),
  days: z.array(z.strictObject({ date: z.string().regex(/^\d{4}-\d\d-\d\d$/), sample: backlogSample.nullable() })).max(30),
});
const efficiency = z.strictObject({
  reason: z.enum(["missing_source", "partial_source", "over_budget"]).nullable(),
  receiptsFrom: stamp, deliveredPrs: nullableCount, linkedPrs: nullableCount, unlinkedPrs: nullableCount,
  linkedReceipts: nullableCount, unlinkedReceipts: nullableCount, pricedReceipts: nullableCount, unpricedReceipts: nullableCount,
  providerCashUsd: nullableMs, modeledUsd: nullableMs, inputTokens: nullableCount, outputTokens: nullableCount, tokenReceipts: nullableCount,
});
const schema = z.strictObject({ version: z.literal(REPOSITORY_FLOW_VERSION), scope: z.literal("repository"),
  repository: z.string().max(240).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  state: z.enum(["reported", "partial", "not_collected"]), reason: z.enum(["missing_source", "invalid_source", "over_budget"]).nullable(),
  materializedAt: stamp,
  sources: z.strictObject({ openObservedAt: stamp.nullable(), closedObservedAt: stamp.nullable(),
    prCorpus: z.enum(["complete", "partial", "unavailable"]), prFreshness: z.enum(["fresh", "stale", "unknown"]),
    ledgerObservedAt: stamp.nullable(), ledgerCorpus: z.enum(["observed", "partial", "unavailable"]),
    earliestLedgerAt: stamp.nullable(), latestLedgerAt: stamp.nullable(), observedPrs: nullableCount,
    observedRepairIdentities: nullableCount }),
  limits: z.strictObject({ prRows: z.literal(MAX_PRS), repairIdentities: z.literal(MAX_REPAIR_IDENTITIES),
    publicBytes: z.literal(REPOSITORY_FLOW_MAX_BYTES), evidencePerWindow: z.literal(64) }),
  gaps: z.array(z.string().max(160)).max(16),
  notCollected: z.strictObject({ firstPass: z.literal(unknowns.firstPass), repairLatency: z.literal(unknowns.repairLatency),
    backlog: z.literal(unknowns.backlog), efficiency: z.literal(unknowns.efficiency) }),
  windows: z.array(z.strictObject({ days: z.union([z.literal(7), z.literal(30)]), from: stamp, through: stamp,
    coverage: z.strictObject({ opened: z.enum(["complete", "observed", "unknown"]), merged: z.enum(["complete", "observed", "unknown"]),
      repairs: z.enum(["observed", "unknown"]), partialCounts: z.literal("observed lower bounds; not complete historical totals") }),
    buckets: z.array(bucketSchema).max(30), summary: summarySchema,
    firstPass: firstPass.optional(), repairLatency: repairLatency.optional(), backlog: backlog.optional(), efficiency: efficiency.optional(),
    evidence: z.array(z.strictObject({ prNumber: z.number().int().positive(), url: z.string().max(320),
      kind: z.enum(["opened", "merged", "repair"]), at: stamp })).max(64),
    evidenceTruncated: z.boolean() })).length(2) });
export type RepositoryFlow = z.infer<typeof schema>;
type Repair = { pr: number; head: string; round: string; at: number; reason: typeof reasonNames[number] };
const boardReader = createBoardSnapshotReader();
const time = (v: unknown): number | undefined => typeof v === "string" && stamp.safeParse(v).success ? Date.parse(v) : undefined;
function percentile(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1]!;
}
function empty(repository: string, now: number, reason: RepositoryFlow["reason"]): RepositoryFlow {
  const through = fixedClock(now).iso();
  const endDay = Math.floor(now / DAY_MS) * DAY_MS;
  return { version: REPOSITORY_FLOW_VERSION, scope: "repository", repository, state: "not_collected", reason,
    materializedAt: through, sources: { openObservedAt: null, closedObservedAt: null, prCorpus: "unavailable", prFreshness: "unknown",
      ledgerObservedAt: null, ledgerCorpus: "unavailable", earliestLedgerAt: null, latestLedgerAt: null,
      observedPrs: null, observedRepairIdentities: null },
    limits: { prRows: MAX_PRS, repairIdentities: MAX_REPAIR_IDENTITIES, publicBytes: REPOSITORY_FLOW_MAX_BYTES, evidencePerWindow: 64 },
    gaps: [], notCollected: { ...unknowns }, windows: [7, 30].map(days => ({ days: days as 7 | 30,
      from: fixedClock(endDay - (days - 1) * DAY_MS).iso(), through,
      coverage: { opened: "unknown", merged: "unknown", repairs: "unknown", partialCounts: "observed lower bounds; not complete historical totals" },
      buckets: Array.from({ length: days }, (_, i) => ({ date: fixedClock(endDay - (days - 1 - i) * DAY_MS).iso().slice(0, 10),
        opened: null, merged: null, deliveredTasks: null, repairedPrs: null, repairRounds: null })),
      summary: { opened: null, merged: null, deliveredTasks: null, repairedPrs: null, repairRounds: null,
        repairReasons: { code: null, flake: null, infrastructure: null, conflict: null, unknown: null },
        mergeLatency: { unit: "ms", samples: 0, p50Ms: null, p90Ms: null, missingCreatedAt: 0 },
        openAge: { unit: "ms", censored: true, asOf: null, samples: 0, oldestMs: null, missingCreatedAt: 0 } },
      evidence: [], evidenceTruncated: false })) };
}

export function unavailableRepositoryFlow(repository: string, materializedAt: string): RepositoryFlow | undefined {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) && repository.length <= 240
    ? empty(repository, Date.parse(materializedAt), "invalid_source") : undefined;
}

/** Validate persisted optional data before rendering; unsupported or corrupt data cannot erase Analytics. */
export function publicRepositoryFlow(value: unknown, repository: string, materializedAt: string): RepositoryFlow {
  const now = time(materializedAt) ?? systemClock.now();
  try {
    const input = value as Partial<RepositoryFlow> | null;
    const rejected = new Set<string>();
    const windows = Array.isArray(input?.windows) && input.windows.length === 2 ? input.windows.map(window => {
      if (!window || typeof window !== "object") return window;
      const kept = { ...window };
      for (const [name, graph] of Object.entries({ firstPass, repairLatency, backlog, efficiency })) {
        const key = name as "firstPass" | "repairLatency" | "backlog" | "efficiency";
        if (kept[key] === undefined) continue;
        const reason = Buffer.byteLength(JSON.stringify(kept[key])) > MAX_QUALITY_GRAPH_BYTES ? "over_budget"
          : graph.safeParse(kept[key]).success ? undefined : "invalid_source";
        if (reason) {
          delete kept[key];
          rejected.add(`${key}: ${reason}`);
        }
      }
      return kept;
    }) : undefined;
    const bounded = windows ? { ...input, windows } : value;
    if (Buffer.byteLength(JSON.stringify(bounded)) > REPOSITORY_FLOW_MAX_BYTES) return empty(repository, now, "over_budget");
    const parsed = schema.safeParse(bounded);
    if (!parsed.success || parsed.data.repository !== repository || parsed.data.windows[0]!.days !== 7 ||
      parsed.data.windows[1]!.days !== 30 || parsed.data.windows.some(w => w.buckets.length !== w.days ||
        w.evidence.some(e => e.url !== `https://github.com/${repository}/pull/${e.prNumber}`))) {
      return empty(repository, now, "invalid_source");
    }
    const clocks = [parsed.data.materializedAt, parsed.data.sources.openObservedAt, parsed.data.sources.closedObservedAt,
      parsed.data.sources.ledgerObservedAt, ...parsed.data.windows.map(w => w.through)].filter((v): v is string => v !== null);
    if (clocks.some(v => Date.parse(v) > now) || parsed.data.windows.some(w => Date.parse(w.from) > Date.parse(w.through))) {
      return empty(repository, now, "invalid_source");
    }
    for (const window of parsed.data.windows) {
      if (window.backlog && (window.backlog.days.length !== window.days || window.backlog.days.some(({ date, sample }, index) =>
        date !== window.buckets[index]?.date || sample && (sample.observedAt.slice(0, 10) !== date ||
          Date.parse(sample.observedAt) > Date.parse(window.through) || Date.parse(sample.coveredFrom) > Date.parse(sample.observedAt))))) {
        delete window.backlog;
        rejected.add("backlog: invalid_source");
      }
      if (window.repairLatency?.observedAt && Date.parse(window.repairLatency.observedAt) > Date.parse(window.through)) {
        delete window.repairLatency;
        rejected.add("repairLatency: invalid_source");
      }
      if (window.firstPass && (window.firstPass.eligible !== 0 || window.firstPass.passing !== 0 ||
        window.firstPass.open > window.firstPass.cohort || window.firstPass.unknown !== window.firstPass.cohort)) {
        delete window.firstPass;
        rejected.add("firstPass: invalid_source");
      }
    }
    parsed.data.gaps = [...new Set([...rejected, ...parsed.data.gaps])].slice(0, 16);
    return parsed.data;
  } catch (error) {
    const reason = error instanceof RangeError ? "over_budget" : "invalid_source";
    return empty(repository, now, reason);
  }
}

function projectRecovery(checks: readonly CheckedHead[], repairs: Iterable<Repair>, prs: ReadonlyMap<number, BoardPrRest>,
  from: number, now: number): Omit<z.infer<typeof repairLatency>, "reason"> {
  const episodes = new Map<number, CheckedHead>();
  const completed: { start: CheckedHead; elapsed: number }[] = [];
  let observedAt: string | null = null;
  for (const check of checks) {
    if (Date.parse(check.observedAt) > now) continue;
    observedAt = check.observedAt;
    if (!check.complete) continue;
    const started = episodes.get(check.prNumber);
    if (check.required.failed > 0 && !started) episodes.set(check.prNumber, check);
    if (!started || !check.greenAt || started.policy !== check.policy) continue;
    const elapsed = Date.parse(check.greenAt) - Date.parse(started.firstObservedAt);
    if (elapsed <= 0 || Date.parse(check.observedAt) <= Date.parse(started.firstObservedAt)) continue;
    completed.push({ start: started, elapsed });
    episodes.delete(check.prNumber);
  }
  const included = (start: CheckedHead) => Date.parse(start.firstObservedAt) >= from;
  const finished = completed.filter(({ start }) => included(start));
  const censored = [...episodes.values()].filter(included);
  const byObservedHead = new Map<string, Repair[]>();
  for (const repair of repairs) {
    const key = JSON.stringify([repair.pr, repair.head]);
    const group = byObservedHead.get(key) ?? [];
    group.push(repair);
    byObservedHead.set(key, group);
  }
  const exactRound = (start: CheckedHead, end: number) => {
    const at = Date.parse(start.firstObservedAt);
    return (byObservedHead.get(JSON.stringify([start.prNumber, start.head])) ?? []).filter(round => round.at >= at && round.at <= end).length === 1;
  };
  const samples = finished.map(row => row.elapsed);
  return { observedAt, samples: samples.length, censored: censored.length,
    openCensored: censored.filter(row => prs.get(row.prNumber)?.state === "OPEN").length,
    p50Ms: percentile(samples, .5), p90Ms: percentile(samples, .9),
    withExactRound: finished.filter(({ start, elapsed }) => exactRound(start, Date.parse(start.firstObservedAt) + elapsed)).length +
      censored.filter(start => exactRound(start, now)).length };
}

type Publication = NonNullable<ReturnType<typeof repositoryFlowPublication>>;
const buildProducerSteps = new Set(["recon.done", "diagnose.worker_done", "implement.done", "implement.resumed",
  "implement.continued", "implement.preopen_continued"]);

function deliveredCosts(repository: string, receiptsFrom: string) {
  const maxIdentities = 16_384;
  const publications = new Map<string, Map<string, Publication>>();
  const receipts = new Map<string, {
    run: string; task: string; at: number; repository?: string; cash?: number; modeled?: number; input?: number; output?: number;
  }>();
  let overflow = false, publicationIdentities = 0;
  const amount = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const tokens = (value: unknown): number | undefined => Number.isSafeInteger(value) ? amount(value) : undefined;
  return {
    accept(row: Record<string, unknown>, raw: string, at: number) {
      if (overflow) return;
      const publication = repositoryFlowPublication(row);
      if (publication) {
        const known = publications.get(publication.run) ?? new Map<string, Publication>();
        const identity = JSON.stringify([publication.repository, publication.prNumber, publication.task]);
        if (known.has(identity)) return;
        if (publicationIdentities >= maxIdentities) { overflow = true; return; }
        known.set(identity, publication);
        publications.set(publication.run, known);
        publicationIdentities++;
        return;
      }
      if (row.lane !== "run-task" || typeof row.step !== "string" || !buildProducerSteps.has(row.step) ||
          SPEND_STEP_ROLES[row.step] !== "produced" || spendRoleOf(row) !== "produced" || typeof row.run_id !== "string" ||
          typeof row.task_id !== "string" || row.run_id.length > 160 || row.task_id.length > 160 ||
          row.repository !== undefined && (typeof row.repository !== "string" || row.repository.length > 240)) return;
      const key = fingerprintLedgerLine(raw);
      if (receipts.has(key)) return;
      if (receipts.size >= maxIdentities) { overflow = true; return; }
      const usage = row.token_usage_state !== "partial" && row.token_usage_state !== "unavailable" &&
        row.tokens && typeof row.tokens === "object" ? row.tokens as Record<string, unknown> : undefined;
      const provider = typeof row.provider === "string" ? row.provider : undefined;
      const usd = amount(spendAmountUsd(row));
      const hasRatedCash = provider === "cash" && (row.token_usage_state === "observed" || (usd ?? 0) > 0);
      const hasClaudeApi = provider === "claude" && row.billing_mode === "api" && (usd ?? 0) > 0;
      const modeled = provider === "codex" ? amount(notionalSpendUsd(row))
        : provider === "claude" && row.billing_mode === "subscription" && (usd ?? 0) > 0 ? usd : undefined;
      receipts.set(key, { run: row.run_id, task: row.task_id, at, repository: row.repository as string | undefined,
        cash: hasRatedCash || hasClaudeApi ? usd : undefined, modeled,
        input: tokens(usage?.input), output: tokens(usage?.output) });
    },
    project(merged: ReadonlySet<number>, delivered: ReadonlyMap<number, Set<string>>, prs: ReadonlyMap<number, BoardPrRest>,
      prComplete: boolean, ledgerComplete: boolean): z.infer<typeof efficiency> {
      const selected = [...merged].filter(n => delivered.has(n));
      const result: z.infer<typeof efficiency> = { reason: overflow ? "over_budget" : ledgerComplete && prComplete ? null : "partial_source",
        receiptsFrom, deliveredPrs: selected.length || prComplete ? selected.length : null,
        linkedPrs: null, unlinkedPrs: null, linkedReceipts: null, unlinkedReceipts: null, pricedReceipts: null, unpricedReceipts: null,
        providerCashUsd: null, modeledUsd: null, inputTokens: null, outputTokens: null, tokenReceipts: null };
      if (overflow || !ledgerComplete) return result;
      const selectedIds = new Set(selected);
      const linked = new Set<number>();
      let priced = 0, unpriced = 0, unlinked = 0, tokenReceipts = 0;
      for (const receipt of receipts.values()) {
        const matches = publications.get(receipt.run);
        const candidates = [...matches?.values() ?? []].filter(p => p.repository === repository && selectedIds.has(p.prNumber));
        if (!candidates.length) continue;
        const pr = candidates[0]!;
        if (matches?.size !== 1 || pr.task !== receipt.task || delivered.get(pr.prNumber)?.has(receipt.task) !== true ||
          receipt.at > (time(prs.get(pr.prNumber)?.mergedAt) ?? -Infinity) ||
          receipt.repository !== undefined && receipt.repository !== repository) { unlinked++; continue; }
        linked.add(pr.prNumber);
        if (receipt.cash !== undefined) result.providerCashUsd = (result.providerCashUsd ?? 0) + receipt.cash;
        if (receipt.modeled !== undefined) result.modeledUsd = (result.modeledUsd ?? 0) + receipt.modeled;
        if (receipt.cash !== undefined || receipt.modeled !== undefined) priced++; else unpriced++;
        if (receipt.input !== undefined && receipt.output !== undefined) {
          tokenReceipts++;
          result.inputTokens = (result.inputTokens ?? 0) + receipt.input;
          result.outputTokens = (result.outputTokens ?? 0) + receipt.output;
        }
      }
      if ([result.providerCashUsd, result.modeledUsd].some(value => value !== null && !Number.isFinite(value)) ||
          [result.inputTokens, result.outputTokens].some(value => value !== null && !Number.isSafeInteger(value))) {
        return { reason: "over_budget", receiptsFrom, deliveredPrs: result.deliveredPrs, linkedPrs: null,
          unlinkedPrs: null, linkedReceipts: null, unlinkedReceipts: null, pricedReceipts: null, unpricedReceipts: null,
          providerCashUsd: null, modeledUsd: null, inputTokens: null, outputTokens: null, tokenReceipts: null };
      }
      return { ...result, linkedPrs: linked.size, unlinkedPrs: selected.length - linked.size,
        linkedReceipts: priced + unpriced, unlinkedReceipts: unlinked, pricedReceipts: priced, unpricedReceipts: unpriced, tokenReceipts };
    },
  };
}

/** Existing worker refresh only: reads existing board snapshots and the canonical ledger union, no GitHub call. */
export async function captureRepositoryFlow(root: string, stateDir: string, repository: string | undefined,
  clock: Clock = systemClock): Promise<RepositoryFlow | undefined> {
  if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || repository.length > 240) return undefined;
  const now = clock.now();
  const result = empty(repository, now, "missing_source");
  const history = typeof stateDir === "string" ? readRepositoryFlowHistory(stateDir, repository) : {
    backlog: { ok: false, reason: "missing_source" } as const, checks: { ok: false, reason: "missing_source" } as const,
  };
  const backlogByDay = new Map(history.backlog.ok ? history.backlog.value.rows
    .filter(sample => Date.parse(sample.observedAt) <= now).map(sample => [sample.observedAt.slice(0, 10), sample]) : []);
  const attachHistory = (flow: RepositoryFlow, repairs: Iterable<Repair> = [], prs = new Map<number, BoardPrRest>()) => {
    for (const window of flow.windows) {
      window.backlog = { reason: history.backlog.ok ? history.backlog.value.overBudgetAt ? "over_budget" : null : history.backlog.reason,
        days: window.buckets.map(({ date }) => ({ date, sample: backlogByDay.get(date) ?? null })) };
      const checks = history.checks.ok ? history.checks.value.rows : [];
      window.repairLatency = { reason: history.checks.ok ? history.checks.value.overBudgetAt ? "over_budget" : null : history.checks.reason,
        ...projectRecovery(checks, repairs, prs, Date.parse(window.from), now) };
    }
    return flow;
  };
  const [owner, repo] = repository.split("/") as [string, string];
  const closed = boardReader(root, owner, repo);
  const open = readOpenBoardSnapshot(root, owner, repo);
  if (!open.ok && /bound|oversized/.test(open.reason)) return attachHistory(empty(repository, now, "over_budget"));
  const openAt = open.ok ? time(open.snapshot.savedAt) : undefined;
  const closedAt = time(closed.closedObservedAt);
  const rows = [...closed.closed?.values() ?? [], ...open.ok ? open.snapshot.rows : []];
  if (rows.length > MAX_PRS) return attachHistory(empty(repository, now, "over_budget"));
  const identity = (p: BoardPrRest) => Number.isSafeInteger(p.number) && p.number > 0 &&
    p.url === `https://github.com/${repository}/pull/${p.number}` && ["OPEN", "CLOSED", "MERGED"].includes(p.state);
  if (!rows.every(identity)) return attachHistory(empty(repository, now, "invalid_source"));
  const prs = new Map<number, BoardPrRest>();
  for (const p of rows) {
    const previous = prs.get(p.number);
    if (!previous || (time(p.updatedAt) ?? -1) > (time(previous.updatedAt) ?? -1)) prs.set(p.number, p);
  }
  // Native credit index over data already in hand. No default git-log or GitHub transport is invoked.
  const creditIndex = buildBatchedGithub(owner, repo, { fetchAll: () => [...prs.values()],
    commitTrailerIndex: () => new Map(), now: () => now });
  const lookup = creditIndex.mergedTrailerLookup!();
  const delivered = new Map<number, Set<string>>();
  const credit = (n: number, id: string) => { const ids = delivered.get(n) ?? new Set<string>(); ids.add(id); delivered.set(n, ids); };
  for (const p of creditIndex.listMergedHeadBranches!() ?? []) {
    const id = taskIdFromRunBranch(p.headRefName);
    if (id) credit(p.number, id);
  }
  const candidates = new Set<string>();
  for (const p of prs.values()) {
    for (const match of p.body.matchAll(/^Remudero-Task:[ \t]*(.*?)[ \t]*$/gm)) {
      const id = match[1]!;
      if (parsePrefixedTaskId(id) || /^W\d+-T\d+[A-Za-z]?$/.test(id)) candidates.add(id);
    }
  }
  const prComplete = closed.closed !== undefined && open.ok;
  result.sources.openObservedAt = openAt === undefined ? null : fixedClock(openAt).iso();
  result.sources.closedObservedAt = closedAt === undefined ? null : fixedClock(closedAt).iso();
  result.sources.prCorpus = prComplete ? "complete" : rows.length ? "partial" : "unavailable";
  const prFresh = openAt !== undefined && closedAt !== undefined && now - openAt <= PR_SOURCE_FRESH_MS && now - closedAt <= PR_SOURCE_FRESH_MS;
  result.sources.prFreshness = openAt === undefined || closedAt === undefined ? "unknown" : prFresh ? "fresh" : "stale";
  result.sources.observedPrs = closed.closed !== undefined || open.ok ? prs.size : null;
  const gaps = new Set<string>();
  if (!prComplete) gaps.add("open or closed PR snapshot is missing or incomplete");
  if (openAt === undefined || closedAt === undefined) gaps.add("legacy snapshot has no source observation clock");
  if ((openAt ?? now) > now || (closedAt ?? now) > now) return attachHistory(empty(repository, now, "invalid_source"));
  if (result.sources.prFreshness === "stale") gaps.add("PR checkpoint is older than the Analytics freshness bound");
  let complete = true, live = false, earliest: number | undefined, latest: number | undefined, overflow = false;
  const fingerprints = new Set<string>();
  const repairs = new Map<string, Repair>();
  const corrections: Record<string, unknown>[] = [];
  const ledgerFrom = result.windows[1]!.from;
  const costs = deliveredCosts(repository, ledgerFrom);
  const stream = openLedgerUnion(stateDir, { since: ledgerFrom, dedupe: false,
    onUnreadArchive: () => { complete = false; }, onUnreadLive: () => { complete = false; },
    onUnreadDirectory: () => { complete = false; }, onMalformedRow: () => { complete = false; }, onLiveRead: () => { live = true; },
    onAcceptedRecord: (row, raw) => {
      const at = time(row.ts);
      if (at === undefined || at > now) { complete = false; return; }
      costs.accept(row, raw, at);
      if (row.step === "correction.provenance") corrections.push(row);
      earliest = earliest === undefined ? at : Math.min(earliest, at);
      latest = latest === undefined ? at : Math.max(latest, at);
      if (overflow || row.step !== "fix.dispatch") return;
      const fingerprint = fingerprintLedgerLine(raw);
      if (fingerprints.has(fingerprint)) return;
      if (fingerprints.size >= MAX_REPAIR_IDENTITIES) { overflow = true; return; }
      fingerprints.add(fingerprint);
      // The real fix caller emits repair_pr_url/repair_round_id (fixWorkerReceipt),
      // not the generic aliases older collectors and fixtures used. Decode its
      // caller-owned context with the same projector as private repair accounting.
      const canonical = projectRepairCostContext(row);
      const hasCanonical = row.repair_pr_url !== undefined || row.repair_round_id !== undefined;
      const n = hasCanonical ? canonical.number : row.pr_number;
      const round = hasCanonical ? canonical.roundId : row.round_id;
      const scopeMatches = hasCanonical
        ? canonical.repo === repository &&
          (row.pr_number === undefined || row.pr_number === n) &&
          (row.pr_url === undefined || row.pr_url === row.repair_pr_url) &&
          (row.round_id === undefined || row.round_id === round)
        : row.pr_url === `https://github.com/${repository}/pull/${n}` ||
          row.pr_url === undefined && (row.repository === repository || row.repo === repository);
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0 || typeof row.head_sha !== "string" ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.head_sha) || typeof round !== "string" || !round.length ||
        round.length > 160 || !scopeMatches ||
        row.repository !== undefined && row.repository !== repository ||
        typeof row.repo === "string" && row.repo.includes("/") && row.repo !== repository) {
        gaps.add("repair rows without exact repository PR head and round were excluded"); return;
      }
      const reason = reasonNames.includes(row.reason_class as typeof reasonNames[number])
        ? row.reason_class as typeof reasonNames[number] : "unknown";
      const key = JSON.stringify([n, row.head_sha, round]);
      const previous = repairs.get(key);
      if (!previous) repairs.set(key, { pr: n, head: row.head_sha, round, at, reason });
      else if (previous.at !== at || previous.reason !== reason) {
        previous.at = Math.min(previous.at, at); previous.reason = "unknown";
        gaps.add("conflicting repair identity observations retain unknown classification");
      }
    } });
  try { for await (const row of stream) { void row; } }
  catch {
    // The public ledgerCorpus remains partial/unavailable and repair totals cannot claim completeness.
    complete = false;
    gaps.add("ledger collection failed; repair totals are unavailable");
  }
  // Trailer credit waits for the ledger: a correction debunks its (task, PR url) pair, as in deriveStatus. Only the
  // trailing-window rows are read here, so a correction older than the window is not applied.
  for (const id of candidates) {
    const hit = lookup?.(id);
    if (hit && !debunkedTrailerUrls(corrections, id).has(hit.url)) credit(hit.number, id);
  }
  result.sources.ledgerObservedAt = live ? clock.iso() : null;
  result.sources.ledgerCorpus = live && complete ? "observed" : live || earliest !== undefined ? "partial" : "unavailable";
  result.sources.earliestLedgerAt = earliest === undefined ? null : fixedClock(earliest).iso();
  result.sources.latestLedgerAt = latest === undefined ? null : fixedClock(latest).iso();
  result.sources.observedRepairIdentities = repairs.size || live ? repairs.size : null;
  if (!complete || !live) gaps.add("retained ledger corpus is unavailable or partially readable");
  gaps.add("repair counts cover observed retained receipts, not verified full historical absence");
  if (overflow) gaps.add("repair receipt identity budget exceeded");
  for (const window of result.windows) {
    const from = Date.parse(window.from);
    const inWindow = (at: number | undefined): at is number => at !== undefined && at >= from && at <= now;
    const counts = new Map(window.buckets.map(b => [b.date, { opened: new Set<number>(), merged: new Set<number>(),
      tasks: new Set<string>(), repairs: new Set<number>(), rounds: new Set<string>() }]));
    const opened = new Set<number>(), merged = new Set<number>(), tasks = new Set<string>();
    const latencies: number[] = [], ages: number[] = [];
    let missingCreation = 0, missingOpenCreation = 0, missingMerge = false, missingOpened = false, openCohort = 0;
    const evidence: RepositoryFlow["windows"][number]["evidence"] = [];
    const add = (p: number, kind: "opened" | "merged" | "repair", at: number) => {
      if (evidence.length < 64) evidence.push({ prNumber: p, url: `https://github.com/${repository}/pull/${p}`, kind, at: fixedClock(at).iso() });
      else window.evidenceTruncated = true;
    };
    for (const p of prs.values()) {
      const created = time(p.createdAt), mergedAt = time(p.mergedAt);
      if (created === undefined || created > now) missingOpened = true;
      if (inWindow(created)) {
        opened.add(p.number);
        if (p.state === "OPEN") openCohort++;
        counts.get(fixedClock(created).iso().slice(0, 10))!.opened.add(p.number);
        add(p.number, "opened", created);
      }
      if (p.state === "MERGED" && (mergedAt === undefined || mergedAt > now) && (time(p.updatedAt) ?? now) >= from) missingMerge = true;
      if (p.state === "MERGED" && inWindow(mergedAt)) {
        merged.add(p.number); const bucket = counts.get(fixedClock(mergedAt).iso().slice(0, 10))!; bucket.merged.add(p.number);
        for (const task of delivered.get(p.number) ?? []) { tasks.add(task); bucket.tasks.add(task); }
        if (created === undefined || created > mergedAt) missingCreation++; else latencies.push(mergedAt - created);
        add(p.number, "merged", mergedAt);
      }
      if (p.state === "OPEN") {
        if (created === undefined || openAt === undefined || created > openAt) missingOpenCreation++; else ages.push(openAt - created);
      }
    }
    const observed = overflow ? [] : [...repairs].filter(([, r]) => inWindow(r.at));
    const repairedPrs = new Set(observed.map(([, r]) => r.pr));
    const repairKnown = observed.length > 0;
    const reasons = { code: 0, flake: 0, infrastructure: 0, conflict: 0, unknown: 0 };
    for (const [key, r] of observed) {
      const bucket = counts.get(fixedClock(r.at).iso().slice(0, 10))!;
      bucket.repairs.add(r.pr); bucket.rounds.add(key); reasons[r.reason]++; add(r.pr, "repair", r.at);
    }
    const mergesKnown = prComplete && prFresh && !missingMerge;
    const openedKnown = prComplete && prFresh && !missingOpened;
    const observedCount = (count: number, isComplete: boolean) => isComplete || count > 0 ? count : null;
    window.coverage = { opened: openedKnown ? "complete" : opened.size ? "observed" : "unknown",
      merged: mergesKnown ? "complete" : merged.size ? "observed" : "unknown", repairs: repairKnown ? "observed" : "unknown",
      partialCounts: "observed lower bounds; not complete historical totals" };
    for (const bucket of window.buckets) {
      const count = counts.get(bucket.date)!;
      Object.assign(bucket, { opened: observedCount(count.opened.size, openedKnown), merged: observedCount(count.merged.size, mergesKnown),
        deliveredTasks: observedCount(count.tasks.size, mergesKnown), repairedPrs: observedCount(count.repairs.size, false),
        repairRounds: observedCount(count.rounds.size, false) });
    }
    Object.assign(window.summary, { opened: observedCount(opened.size, openedKnown), merged: observedCount(merged.size, mergesKnown),
      deliveredTasks: observedCount(tasks.size, mergesKnown), repairedPrs: repairKnown ? repairedPrs.size : null,
      repairRounds: repairKnown ? observed.length : null,
      repairReasons: repairKnown ? reasons : { code: null, flake: null, infrastructure: null, conflict: null, unknown: null },
      mergeLatency: { unit: "ms", samples: latencies.length, p50Ms: percentile(latencies, .5), p90Ms: percentile(latencies, .9), missingCreatedAt: missingCreation },
      openAge: { unit: "ms", censored: true, asOf: result.sources.openObservedAt, samples: ages.length,
        oldestMs: ages.length ? Math.max(...ages) : null, missingCreatedAt: missingOpenCreation } });
    if (missingOpened || missingMerge || missingCreation || missingOpenCreation) gaps.add("legacy or invalid PR event metadata leaves counts or latency samples incomplete");
    window.firstPass = { reason: "missing_initial_head_evidence", cohort: opened.size, open: openCohort,
      coverage: window.coverage.opened, eligible: 0, passing: 0, unknown: opened.size };
    window.efficiency = costs.project(merged, delivered, prs, mergesKnown, live && complete);
    window.evidence = evidence;
  }
  result.reason = overflow ? "over_budget" : rows.length || prComplete || repairs.size ? null : "missing_source";
  result.state = result.reason === "missing_source" ? "not_collected" : "partial";
  result.gaps = [...gaps].slice(0, 16);
  result.materializedAt = clock.iso();
  return publicRepositoryFlow(attachHistory(result, overflow ? [] : repairs.values(), prs), repository, clock.iso());
}
