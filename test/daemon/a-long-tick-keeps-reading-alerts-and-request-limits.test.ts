import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// A tick waits for its whole lane pool, so it can last hours. The security alert poll and the GitHub request-limit read
// ran once, at its top, so a limit that ran out or a poll that fell due during a long tick waited for the next one.

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function within(predicate: () => boolean, boundMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await pause(5);
  }
  return true;
}

/** One task whose lane stays in flight until `release`, on a clock the test moves; everything before that is tick 1. */
function heldTick(ghQuotaRearmMs: number) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18007-`));
  writeFileSync(join(dir, "tasks.yaml"), "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  const merged = new Set<string>();
  const seen = { steps: [] as string[], alertPolls: 0, exhausted: [] as string[], recovered: [] as string[], coreRemaining: 100 };
  const clock = { ms: Date.UTC(2026, 0, 1) };
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const running = runDaemon(loadPlan(join(dir, "tasks.yaml")), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(clock.ms),
    refreshMerged: () => (id: string) => merged.has(id),
    runOne: async (id: string) => {
      await held;
      merged.add(id);
      return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
    readGhQuota: () => ({ core: { remaining: seen.coreRemaining, resetsAt: "2026-01-01T01:00:00.000Z" } }),
    onQuotaExhausted: ({ bucket }: { bucket: string }) => { seen.exhausted.push(bucket); },
    onQuotaRecovered: ({ bucket }: { bucket: string }) => { seen.recovered.push(bucket); },
    alertPoll: async () => { seen.alertPolls++; return { state: "ok" }; },
    inboxResponder: { scope: { repository: "acme/widget" }, ledgerPath: join(dir, "ledger.ndjson"),
      threadStorePath: join(dir, "inbox-threads.jsonl"), readItems: () => [], reframe: () => {} },
    checkStop: () => undefined,
    checkPause: () => undefined,
    sleep: () => pause(5),
    log: (step: string) => { seen.steps.push(step); },
  } as unknown as DaemonDeps, { max: 1, pollIntervalMs: 5, ghQuotaRearmMs });
  const count = (step: string): number => seen.steps.filter((row) => row === step).length;
  return { seen, clock, count, end: async () => { release(); await running; } };
}

const MINUTE = 60_000;

test("W1-T18007 criterion 1: a request limit that runs out during a long tick is reported once, and so is its recovery", async () => {
  const h = heldTick(15 * MINUTE);
  try {
    assert.ok(await within(() => h.count("daemon.quota") === 1), "positive control: the tick's top read the limit");
    h.seen.coreRemaining = 0;
    h.clock.ms += 15 * MINUTE;
    assert.ok(await within(() => h.seen.exhausted.length === 1), "the exhaustion is reported");
    h.clock.ms += 15 * MINUTE;
    assert.ok(await within(() => h.count("daemon.quota") === 3));
    assert.deepEqual(h.seen.exhausted, ["core"], "still exhausted: not reported again");
    h.seen.coreRemaining = 90;
    h.clock.ms += 15 * MINUTE;
    assert.ok(await within(() => h.seen.recovered.length === 1), "the recovery is reported");
    assert.equal(h.count("daemon.tick"), 1, "all inside tick 1");
  } finally {
    await h.end();
  }
});

test("W1-T18007 criterion 2: a security alert poll that falls due during a long tick runs in it", async () => {
  const h = heldTick(15 * MINUTE);
  try {
    assert.ok(await within(() => h.seen.alertPolls === 1), "positive control: the tick polled at its top");
    h.clock.ms += 7 * 60 * MINUTE;
    assert.ok(await within(() => h.seen.alertPolls === 2), `saw ${h.seen.alertPolls} poll(s)`);
    assert.equal(h.count("daemon.tick"), 1, "inside tick 1");
  } finally {
    await h.end();
  }
});

test("W1-T18007 invariant: inside one tick, neither read repeats before its own interval has passed", async () => {
  const h = heldTick(15 * MINUTE);
  try {
    assert.ok(await within(() => h.seen.alertPolls === 1 && h.count("daemon.quota") === 1), "positive control");
    h.clock.ms += 14 * MINUTE;
    await pause(150);
    assert.deepEqual([h.seen.alertPolls, h.count("daemon.quota")], [1, 1]);
  } finally {
    await h.end();
  }
});
