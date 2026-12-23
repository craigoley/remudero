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
//
// FALSIFIERS: test/worker/a-run-child-releases-its-setup-before-the-agent-wait.test.ts (PR 13138), and
// test/worker/a-run-child-gives-its-unused-memory-back-to-the-system-when-its-agent-starts.test.ts (the pages, reviews and fixes).
import { getHeapStatistics } from "node:v8";

import { fullCollection } from "./daemon-memory-policy.js";

/** The row a run child writes at the start of each agent wait: the heap before and after its collection. */
export const RUN_AGENT_WAIT_HEAP_STEP = "run.agent_wait_heap";

export interface AgentWaitHeap {
  heap_used_before_bytes: number;
  heap_used_after_bytes: number;
  heap_total_after_bytes: number;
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
  maxRssBytes?: () => number;
  clock?: () => number;
}

/** Collects once and measures around it. Rejects only when the collection itself does; the caller ledgers that. */
export async function collectAtAgentWait(io: AgentWaitHeapIo = {}): Promise<AgentWaitHeap> {
  const heap = io.heap ?? getHeapStatistics;
  const clock = io.clock ?? (() => performance.now());
  const rss = io.rss ?? (() => process.memoryUsage.rss());
  const before = heap().used_heap_size;
  const rssBefore = rss();
  const start = clock();
  await (io.collect ?? fullCollection)();
  const collectMs = Math.round(clock() - start);
  const after = heap();
  return {
    heap_used_before_bytes: before,
    heap_used_after_bytes: after.used_heap_size,
    heap_total_after_bytes: after.total_heap_size,
    rss_before_bytes: rssBefore,
    rss_after_bytes: rss(),
    max_rss_bytes: (io.maxRssBytes ?? (() => process.resourceUsage().maxRSS * 1024))(),
    collect_ms: collectMs,
  };
}

let atAgentStart: (() => void) | undefined;

/** A run child hosting detached work (a review or a fix) names what runs as each of its agents starts. Returns the undo. */
export function installAgentStartHook(hook: () => void): () => void {
  const previous = atAgentStart;
  atAgentStart = hook;
  return () => { atAgentStart = previous; };
}

/** The worker spawn calls this once its start is committed. Does nothing in a process that installed no hook: the daemon. */
export function noteAgentStart(): void {
  atAgentStart?.();
}
