// src/lib/agent-wait-heap.ts — a run child collects its heap at the start of each agent wait, and says what it freed.
//
// WHY: OBSERVED 2026-10-19 (logs-8864/mempress-*), the W1-T9338 run child peaked at 915 MB, then sat 1 h waiting on its
// agent with 48 MB resident and 565 MB in swap, 29 s of CPU. A wait allocates almost nothing, so no GC comes to take the
// setup garbage, and the kernel swaps it out instead. runTask drops its setup plan before the first wait (releasePlan in
// src/run-task.ts); this module then runs the daemon's own full collection, whose `last-resort` flavor also hands the
// emptied pages back to the system. `vm.measureMemory`, used here before, freed the objects and kept the pages: MEASURED
// 2026-12-22 (Node 24.24.0) an 865 MB child stayed at 865 MB, and the kernel then swaps those empty pages out.
//
// It runs when the agent starts, never later: a heap already in swap would be read back in to be collected.
// OBSERVED 2026-12-25: a census found about 150 MiB more per waiting child than it held as its wait began. So a second reading
// ten minutes in says where the memory went. It collects nothing: smaps are page tables, and reading them brings no page back.
//
// FALSIFIERS: test/worker/a-run-child-releases-its-setup-before-the-agent-wait.test.ts (PR 13138), and
// test/worker/a-run-child-gives-its-unused-memory-back-to-the-system-when-its-agent-starts.test.ts (the pages, reviews and fixes),
// and test/worker/a-waiting-child-says-what-its-memory-is-made-of.test.ts (the split and the second reading).
import { readFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";

import { fullCollection } from "./daemon-memory-policy.js";
import { forgetRebuildableCaches, type ForgottenCaches } from "./rebuildable-caches.js";

/** The row a run child writes at the start of each agent wait: the heap before and after its collection. */
export const RUN_AGENT_WAIT_HEAP_STEP = "run.agent_wait_heap";

/** The row of the second reading, for a wait that lasts at least {@link AGENT_WAIT_SECOND_READING_MS}. */
export const RUN_AGENT_WAIT_MEMORY_STEP = "run.agent_wait_memory";
export const AGENT_WAIT_SECOND_READING_MS = 10 * 60_000;

/** This process's private memory by owner, in RAM and swap together. Empty where the system has no smaps. */
export interface PrivateMemorySplit {
  /** What the C allocator holds: its main area and its further arenas, with the pages it keeps after a free. */
  malloc_bytes?: number;
  /** Every other private page: V8's heap, the buffers mapped on their own, and what the process wrote into its own copy
   *  of a file's pages (a binary's or library's data). */
  other_private_bytes?: number;
  /** The part of the whole process that is in swap. */
  swap_bytes?: number;
}

export interface AgentWaitHeap extends PrivateMemorySplit, ForgottenCaches {
  heap_used_before_bytes: number;
  heap_used_after_bytes: number;
  heap_total_after_bytes: number;
  /** Buffers and texts JavaScript holds outside V8's heap, so the rest of the private memory can be told from both. */
  external_bytes: number;
  rss_before_bytes: number;
  rss_after_bytes: number;
  /** The process's resident high-water mark so far. */
  max_rss_bytes: number;
  collect_ms: number;
}

export interface AgentWaitHeapIo {
  heap?: () => { used_heap_size: number; total_heap_size: number };
  collect?: () => unknown;
  rss?: () => number;
  externalBytes?: () => number;
  maxRssBytes?: () => number;
  clock?: () => number;
  smaps?: () => string;
  forget?: () => ForgottenCaches;
}

/** Costs about 5 ms of CPU for a 585 MiB process (MEASURED 2026-12-25), so it runs at most twice per wait. */
export function privateMemorySplit(smaps: () => string = () => readFileSync("/proc/self/smaps", "utf8")): PrivateMemorySplit {
  let text: string;
  try { text = smaps(); }
  catch (error) {
    void error; // No /proc (macOS) or no right to read it: the row leaves the fields out, which no reader takes for a zero.
    return {};
  }
  let malloc = 0, other = 0, swap = 0;
  let owner: "malloc" | "other" | "shared" = "shared";
  for (const line of text.split("\n")) {
    const mapping = /^([0-9a-f]+)-[0-9a-f]+ (\S+) \S+ \S+ (\d+) *(.*)$/.exec(line);
    if (mapping) {
      const [, start, mode, inode, name] = mapping;
      // glibc maps each further arena at a multiple of 64 MiB; V8's code range can sit on one too, and is executable.
      const arena = Number.parseInt(start!, 16) % (64 * 1024 * 1024) === 0 && !mode!.includes("x");
      const malloced = name === "[heap]" || (inode === "0" && arena);
      owner = mode!.endsWith("s") ? "shared" : malloced ? "malloc" : "other";
      continue;
    }
    const size = /^(Anonymous|Swap): +(\d+) kB$/.exec(line);
    if (!size) continue;
    const bytes = Number(size[2]) * 1024;
    if (size[1] === "Swap") swap += bytes;
    if (owner === "malloc") malloc += bytes;
    else if (owner === "other") other += bytes;
  }
  return { malloc_bytes: malloc, other_private_bytes: other, swap_bytes: swap };
}

/** Drops the caches the next read can rebuild, then collects once and measures around both. Rejects only when the collection itself does; the caller ledgers that. */
export async function collectAtAgentWait(io: AgentWaitHeapIo = {}): Promise<AgentWaitHeap> {
  const heap = io.heap ?? getHeapStatistics;
  const clock = io.clock ?? (() => performance.now());
  const rss = io.rss ?? (() => process.memoryUsage.rss());
  const before = heap().used_heap_size;
  const rssBefore = rss();
  const start = clock();
  const forgotten = (io.forget ?? forgetRebuildableCaches)();
  await (io.collect ?? fullCollection)();
  const collectMs = Math.round(clock() - start);
  const after = heap();
  return {
    heap_used_before_bytes: before,
    heap_used_after_bytes: after.used_heap_size,
    heap_total_after_bytes: after.total_heap_size,
    external_bytes: (io.externalBytes ?? (() => process.memoryUsage().external))(),
    rss_before_bytes: rssBefore,
    rss_after_bytes: rss(),
    max_rss_bytes: (io.maxRssBytes ?? (() => process.resourceUsage().maxRSS * 1024))(),
    collect_ms: collectMs,
    ...forgotten,
    ...privateMemorySplit(io.smaps),
  };
}

/** Writes a wait's first row, and its second if the wait lasts that long. Returns what the caller runs as the wait ends. */
export function observeAgentWait(
  collect: () => Promise<AgentWaitHeap>, log: (step: string, fields: Record<string, unknown>) => void,
): () => void {
  collect().then(
    (heap) => log(RUN_AGENT_WAIT_HEAP_STEP, { ...heap }),
    (error: unknown) => log(RUN_AGENT_WAIT_HEAP_STEP, { error: String((error as Error)?.message ?? error) }),
  );
  const second = setTimeout(() => {
    const { heapUsed, heapTotal, rss, external } = process.memoryUsage();
    log(RUN_AGENT_WAIT_MEMORY_STEP, {
      after_ms: AGENT_WAIT_SECOND_READING_MS, heap_used_bytes: heapUsed, heap_total_bytes: heapTotal, external_bytes: external,
      rss_bytes: rss, ...privateMemorySplit(),
    });
  }, AGENT_WAIT_SECOND_READING_MS);
  second.unref(); // a measurement never keeps a finished process alive
  return () => clearTimeout(second);
}

let atAgentStart: (() => () => void) | undefined;

/** A run child hosting detached work (a review or a fix) names what runs as each of its agents starts, and, by the function
 *  the hook returns, as that agent ends. Returns the undo. */
export function installAgentStartHook(hook: () => () => void): () => void {
  const previous = atAgentStart;
  atAgentStart = hook;
  return () => { atAgentStart = previous; };
}

/** The worker spawn calls this once its start is committed, and what it returns as the agent ends. Does nothing in a process
 *  that installed no hook: the daemon. */
export function noteAgentStart(): () => void {
  return atAgentStart?.() ?? (() => {});
}
