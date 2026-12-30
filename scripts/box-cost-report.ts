import { pathToFileURL } from "node:url";
import { openLedgerUnion } from "../src/lib/ledger-union.js";

export interface CostWindow { sinceMs: number; untilMs: number }
const controlStep = "read_model.view_builds";
const steps = [controlStep, "read_model.slow_view", "serve.memory", "serve.memory_sample_failed"];
const fields = ["calls", "builds", "ms", "maxMs", "cpuMs", "rss_bytes", "swap_bytes", "heap_used_bytes",
  "heap_total_bytes", "external_bytes", "array_buffers_bytes", "limit_bytes", "free_bytes", "headroom",
  "unattributed_bytes", "approx_bytes", "load_ms"];
interface Measure { count: number; sum: number; max: number }
interface Aggregate {
  step: string; view?: string; lane?: string; holder?: string;
  count: number; positiveControl: number; fields: Record<string, Measure>;
}

function validate(window: CostWindow): void {
  if (!Number.isFinite(window.sinceMs) || !Number.isFinite(window.untilMs) || window.sinceMs >= window.untilMs) {
    throw new Error("invalid window");
  }
}

/** Half-open windows; totals describe emitted telemetry, not extrapolated daily costs. */
export async function boxCostReport(stateDir: string, before: CostWindow, after: CostWindow) {
  validate(before);
  validate(after);
  const windows = [before, after];
  const groups = windows.map(() => new Map<string, Aggregate>());
  const controls = [0, 0];
  let unread = 0;
  let liveReads = 0;
  let newestMs = 0;
  const add = (index: number, row: Record<string, unknown>, values: Record<string, unknown>, holder?: string) => {
    const names = {
      step: row.step as string,
      ...(typeof row.view === "string" ? { view: row.view } : {}),
      ...(typeof row.lane === "string" ? { lane: row.lane } : {}),
      ...(holder === undefined ? {} : { holder }),
    };
    const key = JSON.stringify(names);
    let group = groups[index].get(key);
    if (!group) {
      group = { ...names, count: 0, positiveControl: 0, fields: {} };
      groups[index].set(key, group);
    }
    group.count++;
    for (const field of fields) {
      const value = values[field];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const measurement = group.fields[field] ??= { count: 0, sum: 0, max: value };
      measurement.count++;
      measurement.sum += value;
      measurement.max = Math.max(measurement.max, value);
    }
  };
  for await (const row of openLedgerUnion(stateDir, {
    windows,
    since: new Date(Math.min(before.sinceMs, after.sinceMs)).toISOString(),
    onUnreadArchive: () => { unread++; },
    onUnreadLive: () => { unread++; },
    onUnreadDirectory: () => { unread++; },
    onColdExcluded: () => { unread++; },
    onMalformedRow: () => { unread++; },
    onLiveRead: () => { liveReads++; },
  })) {
    const timestamp = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(timestamp)) continue;
    newestMs = Math.max(newestMs, timestamp);
    if (!steps.includes(row.step as string)) continue;
    windows.forEach((window, index) => {
      if (timestamp < window.sinceMs || timestamp >= window.untilMs) return;
      if (row.step === controlStep) controls[index]++;
      add(index, row, row);
      if (row.step === "serve.memory" && Array.isArray(row.holders)) {
        for (const holder of row.holders) {
          if (holder && typeof holder.name === "string") add(index, row, holder, holder.name);
        }
      }
    });
  }
  if (unread > 0 || liveReads !== 1) throw new Error("incomplete ledger read");
  if (controls.some((count) => count === 0)) throw new Error("positive control is zero");
  const results = groups.map((group, index) => {
    for (const aggregate of group.values()) aggregate.positiveControl = controls[index];
    return [...group.values()];
  });
  const deltas = [...new Set([...groups[0].keys(), ...groups[1].keys()])].map((key) => {
    const left = groups[0].get(key), right = groups[1].get(key);
    const names = JSON.parse(key) as Pick<Aggregate, "step" | "view" | "lane" | "holder">;
    const changes: Record<string, { count: number; sum: number }> = {};
    for (const field of new Set([...Object.keys(left?.fields ?? {}), ...Object.keys(right?.fields ?? {})])) {
      changes[field] = { count: (right?.fields[field]?.count ?? 0) - (left?.fields[field]?.count ?? 0),
        sum: (right?.fields[field]?.sum ?? 0) - (left?.fields[field]?.sum ?? 0) };
    }
    return { ...names, count: (right?.count ?? 0) - (left?.count ?? 0),
      positiveControl: { before: controls[0], after: controls[1] }, fields: changes };
  });
  return { controlStep, newestMs, before: { ...before, positiveControl: controls[0], aggregates: results[0] },
    after: { ...after, positiveControl: controls[1], aggregates: results[1] }, deltas };
}

// node --import tsx scripts/box-cost-report.ts STATE_DIR BEFORE_START BEFORE_END AFTER_START AFTER_END
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [stateDir, ...bounds] = process.argv.slice(2);
    if (!stateDir || bounds.length !== 4) throw new Error("invalid arguments");
    const [a, b, c, d] = bounds.map((bound) => Date.parse(bound));
    console.log(JSON.stringify(await boxCostReport(stateDir, { sinceMs: a, untilMs: b }, { sinceMs: c, untilMs: d })));
  } catch (error) {
    const safeReasons = ["invalid arguments", "invalid window", "incomplete ledger read", "positive control is zero"];
    const reason = error instanceof Error && safeReasons.includes(error.message) ? error.message : "ledger read failed";
    console.error(`box cost report refused: ${reason}`);
    process.exitCode = 1;
  }
}
