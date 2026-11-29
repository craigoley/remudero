import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { SCOUT_WINDOW_MS, scoutSymptoms } from "#src/lib/scout-gardener.js";
import { makeLandingReviewRequest } from "#src/run-task.js";

// scout-writer: src/run-task.ts
test("the scout detects landing review failures across both halves of its ledger window", async () => {
  const now = Date.UTC(2026, 10, 29);
  let timestamp = now - 3 * SCOUT_WINDOW_MS / 4;
  const step = "feedback.landing_review.failed";
  const firstUrl = "https://github.com/o/r/pull/20";
  const secondUrl = "https://github.com/o/r/pull/21";
  const calls: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const request = makeLandingReviewRequest(
    (event, fields) => rows.push({ ...fields, step: event, ts: new Date(timestamp).toISOString() }),
    async (pr) => {
      calls.push(pr);
      return pr === "22" ? 0 : 1;
    },
    "o/r",
  );

  request(firstUrl);
  await setImmediate();
  assert.deepEqual(scoutSymptoms(rows, now, () => false), []);

  timestamp = now - SCOUT_WINDOW_MS / 4;
  request(secondUrl);
  request("https://github.com/o/r/pull/22");
  await setImmediate();

  assert.deepEqual(calls, ["20", "21", "22"]);
  assert.deepEqual(rows.map((row) => [row.step, row.pr_url, row.exit_code]), [
    [step, firstUrl, 1],
    [step, secondUrl, 1],
  ]);
  assert.deepEqual(scoutSymptoms(rows, now, () => false), [
    { step, older: 1, newer: 1, total: 2, files: [] },
  ]);
});
