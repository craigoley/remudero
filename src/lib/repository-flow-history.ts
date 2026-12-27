import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readOpenBoardSnapshot } from "./board-snapshot-cache.js";
import { fixedClock } from "./clock.js";
import { writeAtomic, type WriteAtomicIo } from "./fs-race-safe.js";
import { withInflightLock } from "./inflight-lock.js";

export const flowStamp = z.string().datetime();
export const flowHead = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const flowRepository = z.string().max(240).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
const count = z.number().int().nonnegative();
const prNumber = z.number().int().positive();
const dayMs = 86_400_000;
const retentionDays = 45;
const maxHeads = 4096;
const maxBytes = 2 * 1024 * 1024;
const listJoinMs = 5 * 60_000;
export const backlogSample = z.strictObject({
  observedAt: flowStamp, coveredFrom: flowStamp, open: count, oldestMs: count.nullable(), missingCreatedAt: count,
  awaitingReview: count.nullable(), requiredRed: count.nullable(), conflict: count.nullable(), blocked: count.nullable(),
});

const conclusions = ["success", "skipped", "neutral", "pending", "cancelled", "expired", "failed", "missing", "unknown"] as const;
const checkCounts = z.strictObject(Object.fromEntries(conclusions.map(state => [state, count])) as Record<typeof conclusions[number], typeof count>);
const checkedHead = z.strictObject({
  prNumber, head: flowHead, base: z.string().min(1).max(240), observedAt: flowStamp,
  firstObservedAt: flowStamp, policy: z.string().regex(/^[a-f0-9]{64}$/), required: checkCounts,
  complete: z.boolean(), greenAt: flowStamp.nullable(), retried: z.boolean(),
});
type CheckedHead = z.infer<typeof checkedHead>;
const checkpointIdentity = { version: z.literal(1), repository: flowRepository, overBudgetAt: flowStamp.optional() };
const checksCheckpoint = z.strictObject({ ...checkpointIdentity, rows: z.array(checkedHead).max(maxHeads) });
const backlogCheckpoint = z.strictObject({ ...checkpointIdentity, rows: z.array(backlogSample).max(retentionDays) });
type BacklogSample = z.infer<typeof backlogSample>;

export type FlowHistoryIssue = "missing_source" | "invalid_source" | "over_budget" | "write_failed";
type Reading<T> = { ok: true; value: T } | { ok: false; reason: FlowHistoryIssue };
type Section = "backlog" | "checks";
const generation = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function repositoryFlowHistoryPath(stateDir: string, repository: string, section: Section): string {
  return join(stateDir, "cache", "repository-flow", generation(repository), `${section}.json`);
}

function readCheckpoint<S extends z.ZodType<{ repository: string }>>(
  path: string, repository: string, schema: S,
): Reading<z.output<S>> {
  try {
    const fd = openSync(path, "r");
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return { ok: false, reason: "invalid_source" };
      if (stat.size > maxBytes) return { ok: false, reason: "over_budget" };
      const data = Buffer.alloc(stat.size + 1);
      const bytes = readSync(fd, data, 0, data.length, 0);
      if (bytes !== stat.size) return { ok: false, reason: bytes > maxBytes ? "over_budget" : "invalid_source" };
      const parsed = schema.safeParse(JSON.parse(data.toString("utf8", 0, bytes)));
      return parsed.success && parsed.data.repository === repository
        ? { ok: true, value: parsed.data }
        : { ok: false, reason: "invalid_source" };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing_source" : "invalid_source" };
  }
}

function retain<T extends { observedAt: string }>(rows: T[], next: T, same: (row: T) => boolean): T[] {
  if (rows.some(row => same(row) && row.observedAt >= next.observedAt)) return rows;
  const latestAt = rows.at(-1)?.observedAt ?? next.observedAt;
  const newestDay = Math.max(Date.parse(latestAt.slice(0, 10)), Date.parse(next.observedAt.slice(0, 10)));
  const cutoff = newestDay - (retentionDays - 1) * dayMs;
  if (Date.parse(next.observedAt) < cutoff) return rows;
  return [...rows.filter(row => !same(row) && Date.parse(row.observedAt) >= cutoff), next]
    .sort((a, b) => a.observedAt.localeCompare(b.observedAt));
}

function updateHistory<T extends { observedAt: string }>(stateDir: string, repository: string, section: Section,
  schema: z.ZodType<{ repository: string; version: 1; rows: T[]; overBudgetAt?: string }>, next: T,
  update: (rows: T[], next: T) => T[], io?: WriteAtomicIo): FlowHistoryIssue | undefined {
  if (!flowRepository.safeParse(repository).success) return "invalid_source";
  const path = repositoryFlowHistoryPath(stateDir, repository, section);
  try {
    return withInflightLock(join(dirname(path), "locks"), section, () => {
      const previous = readCheckpoint(path, repository, schema);
      if (!previous.ok && previous.reason !== "missing_source") return previous.reason;
      const rows = previous.ok ? previous.value.rows : [];
      const updated = update(rows, next);
      if (updated === rows) return undefined;
      const priorOverflow = previous.ok ? previous.value.overBudgetAt : undefined;
      const overBudgetAt = priorOverflow && Date.parse(next.observedAt) - Date.parse(priorOverflow) < retentionDays * dayMs
        ? priorOverflow : undefined;
      const checkpoint = { version: 1, repository, rows: updated, overBudgetAt };
      const raw = JSON.stringify(checkpoint);
      // Leave space for the refusal clock even when nothing more can fit in the evidence array.
      if (Buffer.byteLength(raw) > maxBytes - 128 || updated.length > (section === "backlog" ? retentionDays : maxHeads)) {
        writeAtomic(path, JSON.stringify({ ...checkpoint, rows, overBudgetAt: next.observedAt }), { mode: 0o600, io });
        return "over_budget";
      }
      writeAtomic(path, raw, { mode: 0o600, io });
      return undefined;
    }, { run_id: "repository-flow" });
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing_source" : "write_failed";
    return reason;
  }
}

type InventoryView = {
  prNumber: number; prUrl: string; headSha: string; reviewState: string; checksState: string;
  mergeableState?: string; mergeState?: string; isDraft?: boolean; requiredContextsUnreadable?: boolean;
};

export function recordRepositoryFlowHistory(root: string, stateDir: string, repository: string, now: number,
  views: readonly InventoryView[], listObservedAt?: number, io?: WriteAtomicIo): FlowHistoryIssue | undefined {
  if (!flowRepository.safeParse(repository).success) return "invalid_source";
  const [owner, repo] = repository.split("/") as [string, string];
  const open = readOpenBoardSnapshot(root, owner, repo);
  if (!open.ok) return /bound|oversized/.test(open.reason) ? "over_budget" : "missing_source";
  const { rows, savedAt } = open.snapshot;
  const observed = Date.parse(savedAt);
  if (!flowStamp.safeParse(savedAt).success || observed > now) return "invalid_source";

  const byNumber = new Map(views.map(view => [view.prNumber, view]));
  const unique = new Set<number>();
  let matched = rows.length === 0 || (listObservedAt !== undefined && listObservedAt <= now &&
    Math.abs(listObservedAt - observed) <= listJoinMs && fixedClock(listObservedAt).iso().slice(0, 10) === savedAt.slice(0, 10) &&
    byNumber.size === views.length && rows.length === views.length);
  let oldestMs: number | null = null, missingCreatedAt = 0;
  const reasons = { awaitingReview: 0, requiredRed: 0, conflict: 0, blocked: 0 };
  let checksKnown = true, mergeKnown = true;
  for (const row of rows) {
    const url = `https://github.com/${repository}/pull/${row.number}`;
    if (!prNumber.safeParse(row.number).success || unique.has(row.number) || row.url !== url) return "invalid_source";
    unique.add(row.number);
    const created = Date.parse(row.createdAt ?? "");
    if (Number.isFinite(created) && created <= observed) oldestMs = Math.max(oldestMs ?? 0, observed - created);
    else missingCreatedAt++;
    const view = byNumber.get(row.number);
    if (!view || view.prUrl !== url || view.headSha !== row.headRefOid || !flowHead.safeParse(view.headSha).success) {
      matched = false;
      continue;
    }
    if (!view.isDraft && (view.reviewState === "none" || view.reviewState === "pending")) reasons.awaitingReview++;
    if (view.checksState === "red") reasons.requiredRed++;
    checksKnown &&= view.checksState !== "none" && view.requiredContextsUnreadable !== true;
    if (view.mergeState === "dirty" || view.mergeableState === "dirty") reasons.conflict++;
    if (view.mergeableState === "blocked") reasons.blocked++;
    mergeKnown &&= view.mergeableState !== undefined && view.mergeableState !== "unknown";
  }
  const sample: BacklogSample = {
    observedAt: savedAt, coveredFrom: matched ? fixedClock(Math.min(listObservedAt ?? observed, observed)).iso() : savedAt,
    open: rows.length, oldestMs, missingCreatedAt, awaitingReview: matched ? reasons.awaitingReview : null,
    requiredRed: matched && checksKnown ? reasons.requiredRed : null,
    conflict: matched && mergeKnown ? reasons.conflict : null, blocked: matched && mergeKnown ? reasons.blocked : null,
  };
  return updateHistory(stateDir, repository, "backlog", backlogCheckpoint, sample, (existing, next) => {
    const sameDay = (row: BacklogSample) => row.observedAt.slice(0, 10) === next.observedAt.slice(0, 10);
    const prior = existing.find(sameDay);
    if (prior) {
      const validReasons = (row: BacklogSample) => row.awaitingReview !== null;
      // Preserve the last joined sample if the newest inventory lacks the corresponding view.
      if (validReasons(prior) && !validReasons(next)) return existing;
      if (!validReasons(prior) && validReasons(next) && prior.observedAt === next.observedAt) {
        return retain(existing.filter(row => !sameDay(row)), next, sameDay);
      }
    }
    return retain(existing, next, sameDay);
  }, io);
}

export function readRepositoryFlowHistory(stateDir: string, repository: string) {
  return {
    backlog: readCheckpoint(repositoryFlowHistoryPath(stateDir, repository, "backlog"), repository, backlogCheckpoint),
    checks: readCheckpoint(repositoryFlowHistoryPath(stateDir, repository, "checks"), repository, checksCheckpoint),
  };
}

type Attempt = { id: number; name: string; app?: number; channel: "check" | "status"; state: string; endedAt?: string };
type HeadRead = {
  prNumber: number; head: string; base: string; observedAt: string;
  requirements: ReadonlyMap<string, number | null>; attempts: readonly Attempt[]; complete: boolean;
};

function conclusion(state: string): typeof conclusions[number] {
  const normalized = state.toLowerCase();
  switch (normalized) {
    case "success": case "skipped": case "neutral": case "cancelled": return normalized;
    case "queued": case "in_progress": case "pending": case "waiting": case "requested": return "pending";
    case "stale": return "expired";
    case "failure": case "error": case "timed_out": case "startup_failure": case "action_required": return "failed";
    default: return "unknown";
  }
}

export function recordRepositoryFlowChecks(stateDir: string, repository: string, read: HeadRead): FlowHistoryIssue | undefined {
  if (read.requirements.size === 0 || read.requirements.size > 256 || read.attempts.length > maxHeads) return "over_budget";
  const policy = generation([read.base, [...read.requirements].sort(([a], [b]) => a.localeCompare(b))]);
  const required = checkCounts.parse(Object.fromEntries(conclusions.map(state => [state, 0])));
  let retried = false, greenAt = "", complete = read.complete;
  const current = new Map<string, Attempt>();
  for (const attempt of read.attempts) {
    const pin = read.requirements.get(attempt.name);
    if (pin === undefined || (pin !== null && pin !== -1 && attempt.app !== pin)) continue;
    const key = JSON.stringify([attempt.name, attempt.channel, attempt.app ?? null]);
    const previous = current.get(key);
    if (previous && previous.id !== attempt.id && attempt.channel === "check") retried = true;
    if (!previous || previous.id < attempt.id) current.set(key, attempt);
  }
  const represented = new Set<string>();
  for (const attempt of current.values()) {
    represented.add(attempt.name);
    const state = conclusion(attempt.state);
    required[state]++;
    if (state === "success" || state === "skipped" || state === "neutral") {
      if (!flowStamp.safeParse(attempt.endedAt).success || Date.parse(attempt.endedAt!) > Date.parse(read.observedAt)) complete = false;
      else if (Date.parse(attempt.endedAt!) > (greenAt ? Date.parse(greenAt) : -Infinity)) greenAt = attempt.endedAt!;
    }
  }
  required.missing = read.requirements.size - represented.size;
  const next = checkedHead.safeParse({ prNumber: read.prNumber, head: read.head, base: read.base,
    observedAt: read.observedAt, firstObservedAt: read.observedAt, policy, required, complete, retried,
    greenAt: complete && required.success + required.skipped + required.neutral === current.size && required.missing === 0 ? greenAt : null });
  if (!next.success) return "invalid_source";
  return updateHistory(stateDir, repository, "checks", checksCheckpoint, next.data, (rows, row) => {
    const previous = rows.findLast(item => item.prNumber === row.prNumber);
    if (previous && previous.observedAt >= row.observedAt) return rows;
    const same = previous?.head === row.head && previous.policy === row.policy && previous.greenAt === row.greenAt &&
      previous.complete === row.complete && previous.retried === row.retried && JSON.stringify(previous.required) === JSON.stringify(row.required);
    const retained = retain(rows, { ...row, firstObservedAt: same ? previous.firstObservedAt : row.observedAt },
      item => same && item === previous);
    return retained;
  }, undefined);
}

export type { CheckedHead };
