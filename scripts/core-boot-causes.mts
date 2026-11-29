#!/usr/bin/env node
import { parseArgs } from "node:util";
import { openLedgerUnion } from "#src/lib/ledger-union.js";

const KICKSTART_WINDOW_MS = 30 * 60 * 1_000;
const CORE_CONTAINER = "remudero-daemon";
type LedgerRow = Record<string, unknown>;
type Timed = { at: string; ms: number };
type Boot = Timed & { host: string; run: string };
type FreshnessDecision = { at: string; action: string; reason?: string; daemonAgeMs: number };

const EXIT_CAUSES = {
  "daemon.freshness_exit": "freshness",
  daemon_selfrestart_for_freshness: "freshness",
  "daemon.heap_pressure_exit": "heap",
  "daemon.memory_exit": "memory",
} as const;
type ExitCause = (typeof EXIT_CAUSES)[keyof typeof EXIT_CAUSES];
type BootCause = ExitCause | "same-container-unattributed" | "deploy-kickstart" | "checkout-placement" |
  "new-container-unattributed" | "unknown-predecessor";

type Pending = {
  exit?: ExitCause;
  freshness?: FreshnessDecision;
  latchDrain: boolean;
  kickstart?: Timed;
  handoff?: Timed & { kind: string };
  placement?: Timed;
};
type ClassifiedBoot = {
  at: string;
  previousBootAt?: string;
  cause: BootCause;
  containerChanged?: boolean;
  underThirtyMinutes?: boolean;
  lastFreshnessDecision?: FreshnessDecision;
  latchDrainOpen?: boolean;
  supportingRowAt?: string;
  recycleKind?: string;
};

function timedRows(rows: readonly LedgerRow[]) {
  return rows.flatMap((row) => {
    if (typeof row.ts !== "string") return [];
    const ms = Date.parse(row.ts);
    return Number.isFinite(ms) ? [{ row, at: row.ts, ms }] : [];
  }).sort((a, b) => a.ms - b.ms);
}

function recordEvidence(pending: Pending, previous: Boot, row: LedgerRow, time: Timed) {
  if (row.step === "deploy.kickstart" && row.backend === "recycle-container") pending.kickstart = time;
  if (row.step === "deploy.drain_handoff" && row.backend === "recycle-container" && typeof row.recycle === "string") {
    pending.handoff = { ...time, kind: row.recycle };
  }
  if (row.step === "recycle.checkout_placement" && row.container === CORE_CONTAINER) pending.placement = time;
  if (row.run_id !== previous.run || row.host !== previous.host) return;
  if (row.step === "daemon.freshness_decision" && typeof row.action === "string") {
    pending.freshness = { at: time.at, action: row.action, daemonAgeMs: time.ms - previous.ms,
      ...(typeof row.reason === "string" ? { reason: row.reason } : {}) };
  }
  if (row.step === "daemon.freshness_drain.started") {
    pending.latchDrain ||= row.started_at !== "exit";
  }
  if (row.step === "daemon.freshness_drain.completed") pending.latchDrain = false;
  if (typeof row.step === "string" && Object.hasOwn(EXIT_CAUSES, row.step)) {
    pending.exit = EXIT_CAUSES[row.step as keyof typeof EXIT_CAUSES];
    if (pending.exit === "freshness") pending.latchDrain = false;
  }
}

function classifyBoot(boot: Boot, previous: Boot | undefined, pending: Pending): ClassifiedBoot {
  if (!previous) return { at: boot.at, cause: "unknown-predecessor" };
  const containerChanged = boot.host !== previous.host;
  const common = { at: boot.at, previousBootAt: previous.at, containerChanged,
    underThirtyMinutes: boot.ms - previous.ms < KICKSTART_WINDOW_MS };
  if (!containerChanged) return { ...common, cause: pending.exit ?? "same-container-unattributed" };

  const freshness = { ...(pending.freshness ? { lastFreshnessDecision: pending.freshness } : {}), latchDrainOpen: pending.latchDrain };
  const cutoff = boot.ms - KICKSTART_WINDOW_MS;
  if (pending.kickstart && pending.kickstart.ms > cutoff) {
    const kind = pending.handoff && pending.handoff.ms > cutoff && pending.handoff.ms <= pending.kickstart.ms
      ? pending.handoff.kind : undefined;
    return { ...common, ...freshness, cause: "deploy-kickstart", supportingRowAt: pending.kickstart.at,
      ...(kind ? { recycleKind: kind } : {}) };
  }
  if (pending.placement && pending.placement.ms > cutoff) {
    return { ...common, ...freshness, cause: "checkout-placement", supportingRowAt: pending.placement.at };
  }
  return { ...common, ...freshness, cause: "new-container-unattributed" };
}

/** Classify core boots from the previous container and the evidence within that daemon lifetime. */
export function classifyCoreBoots(rows: readonly LedgerRow[]): ClassifiedBoot[] {
  const boots: ClassifiedBoot[] = [];
  let previous: Boot | undefined;
  let pending: Pending = { latchDrain: false };
  for (const { row, at, ms } of timedRows(rows)) {
    if (row.step === "daemon.boot" && typeof row.host === "string" && typeof row.run_id === "string") {
      const boot = { at, ms, host: row.host, run: row.run_id };
      boots.push(classifyBoot(boot, previous, pending));
      previous = boot;
      pending = { latchDrain: false };
    } else if (previous) {
      recordEvidence(pending, previous, row, { at, ms });
    }
  }
  return boots;
}

const STEPS = ["daemon.boot", ...Object.keys(EXIT_CAUSES), "daemon.freshness_decision",
  "daemon.freshness_drain.started", "daemon.freshness_drain.completed", "deploy.kickstart",
  "deploy.drain_handoff", "recycle.checkout_placement"];

async function main() {
  const { values } = parseArgs({ options: { state: { type: "string" }, since: { type: "string" }, through: { type: "string" } } });
  if (!values.state) throw new Error("usage: node --import tsx scripts/core-boot-causes.mts --state <core state directory> [--since <ISO date>] [--through <ISO date>]");
  const since = values.since === undefined ? -Infinity : Date.parse(values.since);
  const through = values.through === undefined ? Infinity : Date.parse(values.through);
  if (Number.isNaN(since) || Number.isNaN(through) || since > through) throw new Error("invalid boot window");
  const forms = { gzip: 0, plain: 0, live: 0 };
  const unread: string[] = [];
  const rows: LedgerRow[] = [];
  let newestRelevantMs = -Infinity;
  for await (const row of openLedgerUnion(values.state, {
    step: STEPS,
    onSourceRead: ({ form }) => { forms[form]++; },
    onUnreadArchive: (path) => unread.push(path),
    onUnreadLive: (path) => unread.push(path),
  })) {
    rows.push(row);
    if (typeof row.ts === "string") {
      const ms = Date.parse(row.ts);
      if (Number.isFinite(ms)) newestRelevantMs = Math.max(newestRelevantMs, ms);
    }
  }
  if (unread.length) throw new Error(`unable to read ${unread.length} ledger files`);
  const allBoots = classifyCoreBoots(rows);
  if (allBoots.length === 0) throw new Error("the ledger read contained no daemon.boot rows");
  const boots = allBoots.filter(({ at }) => Date.parse(at) >= since && Date.parse(at) <= through);
  const perDay: Record<string, Partial<Record<BootCause, number>>> = {};
  for (const { at, cause } of boots) {
    const counts = perDay[new Date(at).toISOString().slice(0, 10)] ??= {};
    counts[cause] = (counts[cause] ?? 0) + 1;
  }
  console.log(JSON.stringify({ forms, newestRelevantRow: new Date(newestRelevantMs).toISOString(), boots, perDay }, null, 2));
}

if (import.meta.main) await main();
