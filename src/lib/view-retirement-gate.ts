import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { appendLedger } from "./ledger.js";
import { readLedgerUnionRecords } from "./ledger-union.js";

const ROUTE_READS_STEP = "serve.route_reads";
const ROUTE_READS_FILE = "route-reads.json";

export const VIEW_RETIREMENT_GATE_STEP = "view.retirement_gate";
const DAY_MS = 86_400_000;
const WINDOW_MS = 7 * DAY_MS;
const HOUR_MS = 3_600_000;
const MODE_STEPS = ["view.auto_promoted", "view.auto_demoted", "read_model.switch", "read_model.switch_absent", "read_model.switch_unreadable"];

export const VIEW_RETIREMENTS = [
  { task: "W1-T5061", views: ["now", "inbox", "feedback", "host", "repositories", "workstreams"], paths: ["/v1/status", "/v1/recent", "/v1/inbox", "/v1/daemon-health", "/v1/repos", "/v1/repos/summary", "/v1/feedback", "/v1/operator-activity"] },
  { task: "W1-T5062", views: ["agent", "actions", "workstreams", "inbox", "host"], paths: ["/v1/action-results", "/v1/operator-activity", "/v1/inbox/attention-census", "/v1/self-measurement", "/v1/operator-agent/*"] },
  { task: "W1-T5063", views: ["repositories"], paths: ["/v1/repos", "/v1/repos/summary"] },
  { task: "W1-T5065", views: ["analytics"], paths: ["/v1/analytics"] },
] as const;

interface MissingCondition {
  condition: "served_seven_days" | "console_read_view" | "console_read_old_route" | "source";
  subject: string;
  lastSeenAt: string | null;
  reason: string;
}

export interface ViewRetirementReport {
  retirement_task: string;
  answer: "met" | "not_met" | "unknown";
  asOf: string;
  windowStart: string;
  missing: MissingCondition[];
}

interface RetirementReads {
  since: string | null;
  routes: { path: string; console?: { lastAt: string | null } }[];
}

interface GateOptions {
  ledgerPath: string;
  routeReadsDir: string;
  routeReads: { summary(): RetirementReads };
  modeOf: (view: string) => string | undefined;
  clock?: Clock;
  every?: (fn: () => void, ms: number) => () => void;
  readLedger?: typeof readLedgerUnionRecords;
  /** Records one report row. Serve passes its own log, like its other periodic reports. */
  write?: (row: ViewRetirementReport) => void;
}

const stamp = (value: unknown): number => typeof value === "string" ? Date.parse(value) : NaN;
const iso = (ms: number): string => fixedClock(ms).iso();
const answerKey = (report: Pick<ViewRetirementReport, "answer" | "missing">): string => JSON.stringify([
  report.answer, report.missing.map(({ condition, subject, reason }) => [condition, subject, reason]),
]);

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function validReadState(value: unknown): value is { since: string; routes: Record<string, unknown> } {
  if (!record(value) || value.version !== 1 || !Number.isFinite(stamp(value.since)) || !record(value.routes)) return false;
  return Object.values(value.routes).every((route) => record(route) && ["console", "fleet"].every((caller) => {
    const totals = route[caller];
    return totals === undefined || (record(totals) && typeof totals.reads === "number" && Number.isFinite(totals.reads) && totals.reads >= 0 &&
      (totals.lastAt === null ? totals.reads === 0 : Number.isFinite(stamp(totals.lastAt))));
  }));
}

// Route templates, including per-instance copies, are the keys counted by serve's route wrapper.
function pathMatches(actual: string, path: string): boolean {
  const base = actual.replace(/^\/v1\/i\/[^/]+\//, "/v1/");
  return path.endsWith("*") ? base.startsWith(path.slice(0, -1)) : base === path;
}

function servedSince(rows: Record<string, unknown>[], view: string, now: number): { since: number; last: string | null; first: number } {
  let since = NaN;
  let first = NaN;
  let last: string | null = null;
  for (const row of rows) {
    const at = stamp(row.ts);
    if (!Number.isFinite(at) || at > now) continue;
    const globalDark = row.step === "read_model.switch_absent" || row.step === "read_model.switch_unreadable";
    if (!globalDark && row.view !== view && !(row.step === "read_model.switch" && row.target === view)) continue;
    if (!Number.isFinite(first)) first = at;
    last = String(row.ts);
    if (row.step === "view.auto_promoted" || (row.step === "read_model.switch" && row.mode === "serve")) {
      if (row.step === "view.auto_promoted" || !Number.isFinite(since)) since = at;
    } else {
      // Selecting auto is intent; only its effective promotion proves that it served.
      since = NaN;
    }
  }
  return { since, last, first };
}

function rollupCoverage(rows: Record<string, unknown>[], start: number, now: number): boolean {
  let through = start;
  const windows = rows.filter((row) => row.step === ROUTE_READS_STEP)
    .map((row): [number, number] => [stamp(row.window_start), stamp(row.window_end)])
    .filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && to <= now && to > start)
    .sort(([a], [b]) => a - b);
  for (const [from, to] of windows) {
    if (from > through) break;
    through = Math.max(through, to);
  }
  return through >= Math.floor(now / HOUR_MS) * HOUR_MS;
}

/** Advisory only: no switch, route or dispatch hold is changed by this report. */
export function startViewRetirementGate(opts: GateOptions): { ready: Promise<void>; tick: () => Promise<void>; stop: () => void } {
  const clock = opts.clock ?? systemClock;
  const abort = new AbortController();
  let running: Promise<void> | undefined;
  let stopped = false;
  const previous = new Map<string, { day: string; key: string }>();

  const report = async (): Promise<void> => {
    const now = clock.now(), start = now - WINDOW_MS;
    const asOf = iso(now), day = asOf.slice(0, 10);
    const sourceMissing: MissingCondition[] = [];
    let rows: Record<string, unknown>[] = [];
    let reads: RetirementReads | undefined;
    const source = (subject: string, reason: string, lastSeenAt: string | null = null): void => {
      sourceMissing.push({ condition: "source", subject, reason, lastSeenAt });
    };
    try {
      rows = await (opts.readLedger ?? readLedgerUnionRecords)(dirname(opts.ledgerPath), {
        step: [...MODE_STEPS, ROUTE_READS_STEP, VIEW_RETIREMENT_GATE_STEP], signal: abort.signal,
        onUnreadArchive: (path) => source(path, "ledger source unreadable"),
        onUnreadLive: (path) => source(path, "ledger source unreadable"),
        onUnreadDirectory: (path) => source(path, "ledger directory unreadable"),
        onColdExcluded: (cold) => {
          if (cold.unreadable || !Number.isFinite(stamp(cold.throughTs)) || stamp(cold.throughTs) >= start) source("ledger", "seven-day history excludes cold archives", cold.throughTs ?? null);
        },
        onMalformedRow: (finding) => {
          if (finding.timestamp === undefined || stamp(finding.timestamp) >= start) source(finding.path, "ledger contains malformed evidence", finding.timestamp ?? null);
        },
      });
      rows.sort((a, b) => stamp(a.ts) - stamp(b.ts));
      if (!rollupCoverage(rows, start, now)) source("ledger", "route-read history does not cover seven days", rows.filter((r) => r.step === ROUTE_READS_STEP).at(-1)?.ts as string ?? null);
    } catch (error) {
      source("ledger", `ledger read failed: ${String(error)}`);
    }
    try {
      const saved = JSON.parse(await readFile(join(opts.routeReadsDir, ROUTE_READS_FILE), "utf8"));
      if (!validReadState(saved)) throw new Error("invalid route-read state");
      reads = opts.routeReads.summary();
      if (stamp(saved.since) > start || !Number.isFinite(stamp(reads.since)) || stamp(reads.since) > start) source("route-reads", "route-read state does not cover seven days", saved.since);
    } catch (error) {
      source("route-reads", `route-read state unreadable: ${String(error)}`);
    }
    if (stopped) return;
    for (const retirement of VIEW_RETIREMENTS) {
      const missing = [...sourceMissing];
      let unknown = sourceMissing.length > 0;
      for (const view of retirement.views) {
        const served = servedSince(rows.filter((row) => MODE_STEPS.includes(String(row.step))), view, now);
        const current = opts.modeOf(view);
        if (!Number.isFinite(served.since) || served.since > start || current !== "serve") {
          missing.push({ condition: "served_seven_days", subject: view, lastSeenAt: served.last,
            reason: "view has not been served for seven days without a demotion" });
          if (!Number.isFinite(served.first) || served.first > start || current === undefined) unknown = true;
        }
        const last = reads?.routes.find((r) => r.path === `/v1/views/${view}`)?.console?.lastAt ?? null;
        if (last === null || stamp(last) < start || stamp(last) > now) missing.push({ condition: "console_read_view", subject: view, lastSeenAt: last, reason: "Console has not read this replacement in the window" });
      }
      for (const path of retirement.paths) {
        const routes = reads?.routes.filter((r) => pathMatches(r.path, path)) ?? [];
        for (const route of routes) {
          const last = route.console?.lastAt;
          if (last && stamp(last) >= start) missing.push({ condition: "console_read_old_route", subject: route.path, lastSeenAt: last, reason: "Console read this old route in the window" });
        }
      }
      const next: ViewRetirementReport = { retirement_task: retirement.task, answer: unknown ? "unknown" : missing.length ? "not_met" : "met", asOf, windowStart: iso(start), missing };
      const persisted = rows.findLast((row) => row.step === VIEW_RETIREMENT_GATE_STEP && row.retirement_task === retirement.task);
      if (!previous.has(retirement.task) && persisted && typeof persisted.asOf === "string" && Array.isArray(persisted.missing)) {
        previous.set(retirement.task, { day: persisted.asOf.slice(0, 10), key: answerKey(persisted as unknown as ViewRetirementReport) });
      }
      const key = answerKey(next), prior = previous.get(retirement.task);
      if (prior?.day === day && prior.key === key) continue;
      if (opts.write) opts.write(next);
      else appendLedger(opts.ledgerPath, { ts: asOf, run_id: "serve", task_id: "SERVE", step: VIEW_RETIREMENT_GATE_STEP, ...next });
      previous.set(retirement.task, { day, key });
    }
  };
  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    return running ??= report().finally(() => { running = undefined; });
  };
  const every = opts.every ?? ((fn, ms) => { const timer = setInterval(fn, ms); timer.unref(); return () => clearInterval(timer); });
  const run = (): Promise<void> => tick().catch((error) => { console.error("view retirement report failed", error); });
  const ready = run();
  const cancel = every(() => { void run(); }, HOUR_MS);
  return { ready, tick, stop: () => { stopped = true; abort.abort(); cancel(); } };
}
