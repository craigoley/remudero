/**
 * W1-T13832: after a serve generation swap, serve reads each view in serve mode once, in its own process, and writes
 * what each answered to a serve.swap_probe ledger row. Follow-up rounds measure when stale or failing views recover.
 * The probe reads through the same path GET /v1/views/<name> uses, is bounded in views and time, and never throws.
 */
import { systemClock, type Clock } from "./clock.js";
import { appendLedger } from "./ledger.js";

/** PRIMARY CONTROL: the most views one probe reads, the same cap as one view batch (VIEW_BATCH_MAX_READS). */
export const SWAP_PROBE_MAX_VIEWS = 32;
/** BACKSTOP: a probe still reading by now writes what it has, with probe_failed. */
export const SWAP_PROBE_TIMEOUT_MS = 10_000;
export const SWAP_PROBE_SETTLE_DELAYS_MS = [15_000, 60_000, 240_000] as const;

/** Who asked for a view read: a client request, or serve's own probe after a generation swap. */
export type ViewAnswerSource = "client" | "swap-probe";
/** One probe read's answer, as the demand window counts it. */
export interface ViewProbeAnswer { status: number; code: string; stale: boolean }
/** What the probe reads views through (views.ts buildReadModelViewRoutes hands it out): every routed view, its effective mode and required params, and one read. */
export interface ViewProbeReader {
  names: readonly string[];
  mode(name: string): "serve" | "shadow" | "off";
  requiredParams(name: string): readonly string[];
  read(name: string, params: URLSearchParams): Promise<ViewProbeAnswer>;
}

/** Which swap a probe request follows. */
export type SwapProbeTrigger = "handoff" | "cold_start" | "crash_restart";
/** The supervisor's request that the generation now serving read each of its views once, after a swap. */
export interface SwapProbeRequest { trigger: SwapProbeTrigger; generation: number; sha: string; fromSha?: string }

/** One view's probe answer; `key` is null and `code` is no_key when the view needs params and holds no body to read. */
export interface SwapProbeViewResult { key: string | null; status?: number; code: string; stale?: boolean }

export type SwapProbeRow = {
  run_id: "serve"; task_id: ""; step: "serve.swap_probe";
  trigger: SwapProbeTrigger; generation: number; sha: string; fromSha?: string;
  views: Record<string, SwapProbeViewResult>; ms: number; probe_failed?: string;
  round?: number; sinceSwapMs?: number; settled?: boolean;
};

export interface SwapProbeOptions {
  reader: ViewProbeReader | undefined;
  /** The keys the read model holds a body for, for one view (for a demand view, the demand book's live keys). */
  heldKeys: (view: string) => readonly string[];
  ledgerPath: string;
  /** `<generation>:<trigger>` of each probe already run, so a repeated request is ignored. */
  seen: Set<string>;
  settle?: { cancel?: () => void };
  schedule?: (run: () => void, ms: number) => () => void;
  clock?: Clock;
  timeoutMs?: number;
  log?: (step: string, extra: Record<string, unknown>) => void;
}

/** The keys of the bodies held for `view`, in the order the read model holds them. */
export function heldViewKeys(bodies: ReadonlyMap<string, { view: string; key: string }> | undefined, view: string): string[] {
  return [...(bodies?.values() ?? [])].filter((entry) => entry.view === view).map((entry) => entry.key);
}

function probeKey(reader: ViewProbeReader, held: readonly string[], view: string): string | undefined {
  if (held.includes("") || reader.requiredParams(view).length === 0) return "";
  return held[0];
}

function failureText(error: unknown): string {
  return `threw: ${String((error as Error)?.message ?? error)}`;
}

/** The time bound, armed before any read starts, so a read that blocks the loop is still measured against it. */
function armBound(ms: number): { expired: Promise<string>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`timeout after ${ms} ms`), ms);
    timer.unref?.();
  });
  return { expired, clear: () => clearTimeout(timer) };
}

/** Reports a failure without letting the report itself throw: the production logger writes the same ledger. */
function report(opts: SwapProbeOptions, extra: Record<string, unknown>): void {
  try {
    opts.log?.("serve.swap_probe_write_failed", extra);
  } catch (reportError) {
    console.error("serve.swap_probe_report_failed", { ...extra, reportReason: String(reportError) });
  }
}

function scheduleUnref(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

async function readWithinBound(clock: Clock, started: number, boundMs: number, read: () => Promise<unknown>): Promise<string | undefined> {
  const bound = armBound(boundMs);
  let failed: string | undefined;
  try {
    failed = await Promise.race([read().then(() => undefined, failureText), bound.expired]);
  } catch (error) {
    // A synchronous reader failure becomes the row's probe_failed reason.
    failed = failureText(error);
  } finally {
    bound.clear();
  }
  return failed ?? (clock.now() - started > boundMs ? `timeout after ${boundMs} ms` : undefined);
}

function writeProbe(opts: SwapProbeOptions, row: SwapProbeRow): void {
  try {
    appendLedger(opts.ledgerPath, row);
  } catch (error) {
    // Observation must not take down the generation when its ledger is unavailable; the report says why.
    report(opts, { reason: String(error), trigger: row.trigger, generation: row.generation });
  }
}

/** Reads the served views, writes the initial row, and schedules bounded re-reads of stale or failing answers. */
export async function runSwapProbe(request: SwapProbeRequest, opts: SwapProbeOptions): Promise<SwapProbeRow | undefined> {
  const once = `${request.generation}:${request.trigger}`;
  if (opts.seen.has(once)) return undefined;
  opts.seen.add(once);
  const { settle, reader } = opts;
  settle?.cancel?.();
  let cancelled = false;
  let cancelTimer: (() => void) | undefined;
  if (settle) settle.cancel = () => {
    cancelled = true;
    cancelTimer?.();
  };

  if (!reader) {
    if (settle) delete settle.cancel;
    return undefined;
  }
  const clock = opts.clock ?? systemClock;
  const started = clock.now();
  const boundMs = opts.timeoutMs ?? SWAP_PROBE_TIMEOUT_MS;
  const views: Record<string, SwapProbeViewResult> = {};
  let served: string[] | undefined;
  const failed = await readWithinBound(clock, started, boundMs, () => {
    served = reader.names.filter((name) => reader.mode(name) === "serve").slice(0, SWAP_PROBE_MAX_VIEWS);
    return Promise.all(served.map(async (name) => {
      const key = probeKey(reader, opts.heldKeys(name), name);
      views[name] = key === undefined
        ? { key: null, code: "no_key" }
        : { key, ...(await reader.read(name, new URLSearchParams(key))) };
    }));
  });

  if (served?.length === 0) {
    if (settle && !cancelled) delete settle.cancel;
    return undefined;
  }
  const identity = {
    run_id: "serve", task_id: "", step: "serve.swap_probe", trigger: request.trigger, generation: request.generation, sha: request.sha,
    ...(request.fromSha === undefined ? {} : { fromSha: request.fromSha }),
  } as const;
  const row: SwapProbeRow = {
    ...identity, views: { ...views }, ms: clock.now() - started, ...(failed === undefined ? {} : { probe_failed: failed }),
  };
  writeProbe(opts, row);

  const reread = async (round: number, pending: Array<[string, string]>): Promise<void> => {
    if (cancelled) return;
    const roundStarted = clock.now();
    const answers: Record<string, SwapProbeViewResult> = {};
    const failure = await readWithinBound(clock, roundStarted, boundMs, () => Promise.all(pending.map(async ([name, key]) => {
      answers[name] = { key, ...(await reader.read(name, new URLSearchParams(key))) };
    })));
    if (cancelled) return;
    const remaining = pending.filter(([name]) => answers[name]?.status !== 200 || answers[name]?.stale !== false);
    const settled = remaining.length === 0;
    const last = round === SWAP_PROBE_SETTLE_DELAYS_MS.length;
    const finished = clock.now();
    writeProbe(opts, {
      ...identity, views: { ...answers }, ms: finished - roundStarted, round, sinceSwapMs: finished - started,
      ...(failure === undefined ? {} : { probe_failed: failure }),
      ...(settled || last ? { settled } : {}),
    });
    if (settled || last) {
      if (settle && !cancelled) delete settle.cancel;
    } else {
      scheduleRound(round + 1, remaining);
    }
  };

  function scheduleRound(round: number, pending: Array<[string, string]>): void {
    if (cancelled) return;
    const onError = (error: unknown): void => {
      if (settle && !cancelled) delete settle.cancel;
      report(opts, { reason: failureText(error), trigger: request.trigger, generation: request.generation, round });
    };
    try {
      cancelTimer = (opts.schedule ?? scheduleUnref)(() => {
        cancelTimer = undefined;
        void reread(round, pending).catch(onError);
      }, SWAP_PROBE_SETTLE_DELAYS_MS[round - 1]!);
    } catch (error) {
      // A scheduler failure is reported without rejecting the initial probe.
      onError(error);
    }
  }

  const pending: Array<[string, string]> = [];
  for (const [name, result] of Object.entries(row.views)) {
    if (result.key !== null && (result.stale || (result.status ?? 0) >= 400)) pending.push([name, result.key]);
  }
  if (pending.length > 0) scheduleRound(1, pending);
  else if (settle && !cancelled) delete settle.cancel;
  return row;
}
