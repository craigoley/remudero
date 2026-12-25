// src/lib/probe-verdicts.ts — W1-T5346, W1-T18827.
//
// The passing containment and isolation proofs of one daemon process, and the pipe on which its build processes share them.
// The proofs live in the daemon's memory alone. Nothing is written to disk: a worker that left its sandbox could forge a file,
// and that is the very worker a later probe must catch.
import type { Duplex } from "node:stream";

import { systemClock, type Clock } from "./clock.js";

/** The passing proof a later run with the same key may rely on. */
export interface ProbeProof {
  runId: string;
  provedAtMs: number;
  provedAt: string;
  containmentReason: string;
  isolationReason: string;
}

export interface ProbeVerdictCache {
  /** The stored pass for `key` — never while the process is held. */
  lookup(key: string): ProbeProof | undefined;
  /** A ticket taken before probing; {@link ProbeVerdictCache.recordPass} refuses it if a hold landed since. */
  open(): number;
  /** Store a clean pass and lift the hold — unless a failure was observed after `ticket` was taken. */
  recordPass(key: string, proof: ProbeProof, ticket: number): boolean;
  /** A probe did not cleanly pass: drop every stored pass and hold until one does. */
  hold(reason: string): void;
  /** Every stored pass, for {@link serveProbeVerdicts}. */
  entries(): Array<[string, ProbeProof]>;
  readonly heldReason: string | undefined;
  /** W1-T18827: why the daemon's passes could not be read, so a broken pipe is told apart from a first build. */
  readonly unshared?: string;
}

export function createProbeVerdictCache(unshared?: string): ProbeVerdictCache {
  const passes = new Map<string, ProbeProof>();
  let generation = 0;
  let heldReason: string | undefined;
  return {
    lookup: (key) => (heldReason === undefined ? passes.get(key) : undefined),
    open: () => generation,
    recordPass: (key, proof, ticket) => {
      if (ticket !== generation) return false;
      passes.set(key, proof);
      heldReason = undefined;
      return true;
    },
    hold: (reason) => {
      passes.clear();
      heldReason = reason;
      generation += 1;
    },
    entries: () => [...passes],
    unshared,
    get heldReason() {
      return heldReason;
    },
  };
}

/** The one cache of this process: a daemon's in-process runs use it, and it is what a daemon serves to its build processes. */
export const PROCESS_PROBE_VERDICTS = createProbeVerdictCache();

/** The descriptor a build process finds the daemon's end of the pipe on. */
export const PROBE_VERDICTS_FD = 4;
/** BACKSTOP: a changed key normally ends a pass; after this long it is proven again though nothing the probes read has changed. */
export const SHARED_PROBE_PASS_MAX_AGE_MS = 4 * 60 * 60_000;
/** BACKSTOP: a daemon that is too busy to answer in this time costs the build one probe, about 45 s. */
export const PROBE_VERDICTS_WAIT_MS = 5_000;
/** BACKSTOP: a longer message is not one of ours. */
const MESSAGE_MAX_CHARS = 1_048_576;

type Message = Record<string, unknown>;

/** Calls `take` for each JSON line, and `fail` once when the stream ends or sends anything else. */
function readMessages(stream: Duplex, take: (message: Message) => void, fail: (reason: string) => void): void {
  let text = "";
  let over = false;
  const end = (reason: string): void => {
    if (over) return;
    over = true;
    fail(reason);
    stream.destroy();
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    if (over) return;
    text += chunk;
    try {
      for (let at = text.indexOf("\n"); at >= 0 && !over; at = text.indexOf("\n")) {
        const line = text.slice(0, at);
        text = text.slice(at + 1);
        take(JSON.parse(line) as Message);
      }
    } catch (error) {
      // Carried, not erased: the reason reaches the build's own ledger row, and nothing read so far is relied on.
      return end(`a message could not be read: ${String((error as Error)?.message ?? error)}`);
    }
    if (text.length > MESSAGE_MAX_CHARS) end("a message is too long");
  });
  stream.on("error", (error) => end(`the pipe failed: ${error.message}`));
  stream.on("close", () => end("the pipe closed"));
}

const send = (stream: Duplex, message: Message): void => {
  if (stream.writable) stream.write(`${JSON.stringify(message)}\n`);
};

/** A proof as it must look on the wire; anything else throws, so a half-read proof is never relied on. */
function readProof(value: unknown): ProbeProof {
  const p = (value ?? {}) as Partial<Record<keyof ProbeProof, unknown>>;
  if (typeof p.runId !== "string" || typeof p.provedAt !== "string" || typeof p.containmentReason !== "string" ||
      typeof p.isolationReason !== "string" || typeof p.provedAtMs !== "number" || !Number.isFinite(p.provedAtMs)) throw new Error("malformed proof");
  return { runId: p.runId, provedAt: p.provedAt, provedAtMs: p.provedAtMs, containmentReason: p.containmentReason, isolationReason: p.isolationReason };
}

const readKey = (value: unknown): string => {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("malformed probe key");
  return value;
};

/**
 * The daemon's end. A build asks for the passes just before it would probe, and reports its own pass or failure as soon as it
 * has one, so the next build sees it. A failure clears every pass, for every build, exactly as inside one process.
 */
export function serveProbeVerdicts(stream: Duplex, cache: ProbeVerdictCache, clock: Pick<Clock, "now"> = systemClock): void {
  readMessages(stream, (message) => {
    if (message.op === "read") {
      const passes = cache.entries().filter(([, proof]) => clock.now() - proof.provedAtMs < SHARED_PROBE_PASS_MAX_AGE_MS);
      send(stream, { op: "state", ticket: cache.open(), passes, ...(cache.heldReason === undefined ? {} : { held: cache.heldReason }) });
    } else if (message.op === "pass") {
      if (typeof message.ticket !== "number") throw new Error("malformed ticket");
      cache.recordPass(readKey(message.key), readProof(message.proof), message.ticket);
    } else if (message.op === "hold") cache.hold(String(message.reason).slice(0, 400));
    // Any other message is a newer build's; this daemon leaves it alone.
  }, () => { /* The build ended, or sent what this daemon cannot read. Its later builds probe for themselves. */ });
}

/** The build's end: the daemon's passes as they are now, in a cache that also tells the daemon what this build proves. Never rejects. */
export function readSharedProbeVerdicts(stream: Duplex, waitMs = PROBE_VERDICTS_WAIT_MS): Promise<ProbeVerdictCache> {
  return new Promise((resolve) => {
    let answered = false;
    const settle = (cache: ProbeVerdictCache): void => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      resolve(cache);
    };
    /** `local`, whose failures also reach the daemon, and whose passes do when this build read a `ticket` to report them by. */
    const reporting = (local: ProbeVerdictCache, ticket?: number): ProbeVerdictCache => ({
      lookup: local.lookup, open: local.open, entries: local.entries, unshared: local.unshared,
      get heldReason() { return local.heldReason; },
      recordPass: (key, proof, localTicket) => {
        const recorded = local.recordPass(key, proof, localTicket);
        // The daemon judges by the ticket of this read, so a failure that any build met since then refuses the pass.
        if (recorded && ticket !== undefined) send(stream, { op: "pass", key, proof, ticket });
        return recorded;
      },
      hold: (reason) => {
        local.hold(reason);
        send(stream, { op: "hold", reason });
      },
    });
    const alone = (reason: string): void => settle(reporting(createProbeVerdictCache(reason)));
    const timer = setTimeout(() => alone(`no answer in ${waitMs} ms`), waitMs);
    readMessages(stream, (message) => {
      if (message.op !== "state" || answered) return;
      const { ticket, passes, held } = message;
      if (typeof ticket !== "number" || !Array.isArray(passes)) throw new Error("malformed state");
      const local = createProbeVerdictCache();
      for (const [key, proof] of passes as unknown[][]) local.recordPass(readKey(key), readProof(proof), local.open());
      if (held !== undefined) local.hold(String(held));
      settle(reporting(local, ticket));
    }, alone);
    send(stream, { op: "read" });
  });
}
