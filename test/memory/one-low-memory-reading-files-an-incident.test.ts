/**
 * W1-T18982: serve's memory invariant waits for 54 minutes of low headroom, so a dip of a few minutes at a start, like the
 * one before the kernel kill of 2026-12-24, raised nothing. One low reading now files one incident per start.
 * The readings below are serve's own, in GiB, from its ledger of 2026-12-24 and 2026-12-25.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { INCIDENT_TEMPLATE_CATALOG } from "#src/lib/incident-templates.js";
import { lowestMemory, startServeMemoryMonitor, type ServeMemorySample } from "#src/lib/serve-memory.js";
import type { ChildProcessMemory } from "#src/lib/worker-heaps.js";

const GIB = 2 ** 30;
const LIMIT = 7.77 * GIB;

interface Reading { free: number | null; child?: { pid?: number; rss?: number; peak?: number; swap?: number } }

function sampleOf({ free, child }: Reading): ServeMemorySample {
  const bytes = (gib: number | undefined): number | undefined => (gib === undefined ? undefined : Math.round(gib * GIB));
  const children: ChildProcessMemory[] = child === undefined ? [] : [{
    name: "read-model", pid: child.pid ?? 7, rss_bytes: bytes(child.rss), peak_rss_bytes: bytes(child.peak), swap_bytes: bytes(child.swap),
  }];
  return {
    rss_bytes: 2 * GIB, heap_used_bytes: GIB, heap_total_bytes: GIB, external_bytes: 0, array_buffers_bytes: 0, limit_bytes: free === null ? null : LIMIT,
    free_bytes: free === null ? null : Math.round(free * GIB), headroom: free === null ? null : (free * GIB) / LIMIT, holders: [], unattributed_bytes: 0,
    ...(children.length > 0 ? { child_processes: children } : {}),
  };
}

/** One start of serve: its monitor takes one sample per reading, in order. */
function start(readings: readonly Reading[], incident?: () => void): { incidents: Array<Record<string, unknown>>; steps: string[] } {
  const incidents: Array<Record<string, unknown>> = [];
  const steps: string[] = [];
  const left = [...readings];
  let tick = (): void => {};
  const stop = startServeMemoryMonitor({
    holders: () => [], sample: () => sampleOf(left.shift()!), log: (step) => void steps.push(step),
    incident: (line) => { incident?.(); incidents.push(line); },
    clock: fixedClock(Date.UTC(2026, 11, 25, 12, 3, 46)),
    setInterval: ((fn: () => void) => { tick = fn; return { unref() {} }; }) as never, clearInterval: (() => {}) as never,
  });
  for (let n = readings.length; n > 0; n--) tick();
  stop();
  return { incidents, steps };
}

test("W1-T18982 criterion 1: one reading under an eighth of the limit files an incident that names what was left", () => {
  const { incidents } = start([{ free: 1.02, child: { rss: 3.6, peak: 3.64, swap: 0.09 } }]);
  assert.deepEqual(incidents.map((row) => [row.step, row.name, row.template_id]), [["incident.event", "serve-memory-dip", "invariant.serve-memory-dip"]]);
  assert.equal(typeof incidents[0]!.fingerprint, "string", "the SRE lane can read it");
  const template = INCIDENT_TEMPLATE_CATALOG.find((entry) => entry.id === "invariant.serve-memory-dip")!;
  const pattern = new RegExp(`^${template.literal.split(/\{[a-z_]+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(-?\\d+(?:\\.\\d+)?)")}$`);
  const values = pattern.exec(String(incidents[0]!.message))?.slice(1).map(Number);
  assert.ok(values, `the message follows its template: ${String(incidents[0]!.message)}`);
  assert.equal((values[0]! / GIB).toFixed(2), "0.89", "free, less the child's swap, less its peak above this sample");
});

test("W1-T18982 criterion 2: a child's peak between two samples counts once, in the sample that first shows it", () => {
  const peaks = new Map<number, number>();
  const left = (reading: Reading): string => (lowestMemory(sampleOf(reading), peaks)!.bytes / GIB).toFixed(2);
  assert.equal(left({ free: 4, child: { rss: 1, peak: 3, swap: 0.5 } }), "1.50", "a new peak");
  assert.equal(left({ free: 4, child: { rss: 1, peak: 3, swap: 0.5 } }), "3.50", "the same peak is past");
  assert.equal(left({ free: 4, child: { rss: 1, peak: 3.2, swap: 0.5 } }), "1.30", "a higher one is new");
  assert.equal(left({ free: 4, child: { pid: 8, rss: 1, peak: 2, swap: 0 } }), "3.00", "another process has its own peak");
  assert.equal(start([{ free: 1.62, child: { rss: 2.84, peak: 3.67, swap: 0.51 } }]).incidents.length, 1, "14:03Z on 12-25: 0.28 GiB was left, although 1.62 was free");
});

test("W1-T18982 criterion 3: a start files one incident, however often its memory falls again", () => {
  assert.equal(start([{ free: 0.9 }, { free: 0.8 }, { free: 5 }, { free: 0.7 }]).incidents.length, 1);
  assert.equal(start([{ free: 5 }, { free: 0.7 }]).incidents.length, 1, "a later dip in the same start is still filed");
  const refused = start([{ free: 0.9 }, { free: 5 }], () => { throw new Error("ledger refused"); });
  assert.deepEqual(refused.steps, ["serve.memory", "serve.memory_escalation_failed", "serve.memory"], "a refused write is named and sampling goes on");
});

test("W1-T18982 guard: the two starts with the memory cuts, and a limit nobody could read, file nothing", () => {
  assert.equal(start([
    { free: 2.68, child: { rss: 2.21, peak: 2.54, swap: 0 } }, { free: 2.94, child: { rss: 2.12, peak: 2.57, swap: 0.25 } },
    { free: 3.62, child: { rss: 2.2, peak: 2.59, swap: 0.28 } }, { free: 3.08, child: { rss: 2.39, peak: 2.8, swap: 0.25 } },
  ]).incidents.length, 0, "the start of 16:11Z");
  assert.equal(start([
    { free: 2.82, child: { rss: 2.15, peak: 2.21, swap: 0.1 } }, { free: 3.26, child: { rss: 2.26, peak: 2.51, swap: 0.23 } },
    { free: 3.42, child: { rss: 2.33, peak: 2.65, swap: 0.23 } },
  ]).incidents.length, 0, "the handoff of 18:20Z");
  assert.equal(start([{ free: null, child: { rss: 3, peak: 3.6 } }]).incidents.length, 0, "unread is unknown, never low");
});
