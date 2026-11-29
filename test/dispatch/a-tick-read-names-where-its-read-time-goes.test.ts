import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { freshReadGeneration, startReadPlane, TICK_READ_MAX_AGE_MS } from "#src/lib/read-plane.js";

const READ_STARTED_AT = Date.parse("2026-10-15T16:54:43.478Z");
const READ_DURATION_MS = 454_974;

test("a stale tick read names its read duration when it is refused", async () => {
  let now = READ_STARTED_AT;
  const clock = clockFromMillisFn(() => now);
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const plane = startReadPlane({
    workerUrl: pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")),
    workerInput: {},
    spawn: () => { throw new Error("worker unavailable"); },
    inline: (facts: { openPrs: number[] }) => {
      now += READ_DURATION_MS;
      return facts;
    },
    clock,
    log: () => {},
  });

  try {
    const published = await plane.read({ openPrs: [12001] });
    now = published.publishedAtMs + TICK_READ_MAX_AGE_MS + 1;

    assert.equal(freshReadGeneration(published, {
      consumer: "full_sweep",
      clock,
      log: (step, extra) => rows.push({ step, extra }),
    }), undefined);
    assert.deepEqual(rows, [{
      step: "tick_read.stale_refused",
      extra: {
        consumer: "full_sweep",
        generation: 1,
        age_ms: TICK_READ_MAX_AGE_MS + 1,
        max_age_ms: TICK_READ_MAX_AGE_MS,
        read_ms: READ_DURATION_MS,
      },
    }]);
  } finally {
    await plane.stop();
  }
});
