import assert from "node:assert/strict";
import { test } from "node:test";
import { createDaemonSlackReclaimer, readSlackSnapshot, reclaimLedgerFields } from "#src/lib/daemon-memory-policy.js";
import { sampleDaemonMemory } from "#src/lib/daemon-memory-telemetry.js";

test("W1-T9404: the reclaim row carries swap and the daemon heartbeat names the arena setting", async (t) => {
  await t.test("the reclaim projection preserves measured swap and omits unread endpoints", () => {
    function reclaim(beforeSwapKiB: number | undefined, afterSwapKiB: number | undefined) {
      let collected = false;
      const reclaimer = createDaemonSlackReclaimer({
        collect: () => { collected = true; },
        setFlags: () => {},
        snapshot: () => readSlackSnapshot({
          rss: () => collected ? 3_000_000_000 : 4_000_000_000,
          readFile: (path) => {
            if (path !== "/proc/self/status") return "max";
            const swap = collected ? afterSwapKiB : beforeSwapKiB;
            if (swap === undefined) throw new Error("fixture status unreadable");
            return `VmSwap: ${swap} kB\n`;
          },
        }),
      });
      return reclaimLedgerFields(reclaimer.reclaim());
    }

    const measured = reclaim(2_000_000, 0);
    assert.equal(measured.reclaim_swap_before_bytes, 2_048_000_000);
    assert.equal(measured.reclaim_swap_after_bytes, 0);
    assert.equal(measured.reclaim_freed_bytes, 3_048_000_000);

    const unreadBefore = reclaim(undefined, 0);
    assert.equal(Object.hasOwn(unreadBefore, "reclaim_swap_before_bytes"), false);
    assert.equal(unreadBefore.reclaim_swap_after_bytes, 0);

    const unreadAfter = reclaim(0, undefined);
    assert.equal(unreadAfter.reclaim_swap_before_bytes, 0);
    assert.equal(Object.hasOwn(unreadAfter, "reclaim_swap_after_bytes"), false);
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
