import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveHeapCeiling, reclaimLedgerFields, type SlackReclaimRecord } from "#src/lib/daemon-memory-policy.js";
import { sampleDaemonMemory } from "#src/lib/daemon-memory-telemetry.js";

test("W1-T9404: the reclaim row carries swap and the daemon heartbeat names the arena setting", async (t) => {
  await t.test("the reclaim projection preserves measured swap and omits unread endpoints", () => {
    const record: SlackReclaimRecord = {
      outcome: "reclaimed",
      pool: "container",
      rss_before_bytes: 4_000_000_000,
      rss_after_bytes: 3_000_000_000,
      heap_used_before_bytes: 500_000_000,
      ceiling: deriveHeapCeiling([], 20, 1_000_000_000),
    };
    const measured = reclaimLedgerFields({ ...record, swap_before_bytes: 2_000_000_000, swap_after_bytes: 0 });
    assert.equal(measured.reclaim_swap_before_bytes, 2_000_000_000);
    assert.equal(measured.reclaim_swap_after_bytes, 0);

    const unread = reclaimLedgerFields(record);
    assert.equal(Object.hasOwn(unread, "reclaim_swap_before_bytes"), false);
    assert.equal(Object.hasOwn(unread, "reclaim_swap_after_bytes"), false);
  });

  await t.test("the heartbeat sample reports the process environment or the default arm", (t) => {
    const previous = process.env.MALLOC_ARENA_MAX;
    t.after(() => {
      if (previous === undefined) delete process.env.MALLOC_ARENA_MAX;
      else process.env.MALLOC_ARENA_MAX = previous;
    });
    const sample = () => sampleDaemonMemory({
      heapStatistics: () => ({ heap_size_limit: 1_000_000_000 }),
      workload: () => ({ active_workers: 0, in_flight_reviews: 0 }),
      bootHeadSha: undefined,
    });

    process.env.MALLOC_ARENA_MAX = "1";
    assert.equal(sample().mem_malloc_arena_max, "1");
    delete process.env.MALLOC_ARENA_MAX;
    assert.equal(sample().mem_malloc_arena_max, "default");
  });
});
