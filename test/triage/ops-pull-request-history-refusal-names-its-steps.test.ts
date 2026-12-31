import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import * as watch from "#src/lib/ops-pr-watch.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ARCHIVE_AT = "2026-01-01T01:00:00.000Z";

test("W1-T19289 criterion 1: an unreadable ops pull-request history refusal names the steps it asked for", async (t) => {
  const { dir } = writeLedger([], { scope: t, rotations: [{ at: ARCHIVE_AT, gz: true, rows: [] }] });
  const archive = join(dir, `ledger.${ARCHIVE_AT.replace(/[:.]/g, "-")}.ndjson.gz`);
  writeFileSync(archive, "damaged gzip");

  const read = await watch.readOpsPullRequestWatchLines(dir);
  assert.equal(read.ok, false);
  assert.deepEqual(read.unread, [archive]);
  assert.equal(typeof watch.opsPullRequestHistoryRefusal, "function");
  assert.equal(watch.opsPullRequestHistoryRefusal(read, watch.OPS_PR_WATCH_LEDGER_STEPS),
    `ops pull request ledger history unreadable: ${archive} (steps ops_pr.red_stalled, ops_pr.watch_unreadable; no window)`);
  assert.equal(watch.opsPullRequestHistoryRefusal({ unread: [] }, watch.OPS_PR_WATCH_LEDGER_STEPS),
    "ops pull request ledger history unreadable: incomplete (steps ops_pr.red_stalled, ops_pr.watch_unreadable; no window)");
});

test("W1-T19289 criterion 2: a complete ops pull-request history read returns the same raw lines in the same order", async (t) => {
  const oldest = { ts: "2026-01-01T00:00:00.000Z", step: watch.OPS_PR_WATCH_UNREADABLE_STEP, reason: "offline" };
  const newer = { ts: "2026-01-01T01:00:00.000Z", step: watch.OPS_PR_RED_STALLED_STEP, pr_number: 7 };
  const live = { ts: "2026-01-01T02:00:00.000Z", step: watch.OPS_PR_RED_STALLED_STEP, pr_number: 8 };
  const { dir } = writeLedger([live], { scope: t, rotations: [
    { at: "2026-01-01T02:00:00.000Z", rows: [newer] },
    { at: ARCHIVE_AT, gz: true, rows: [oldest, { ...oldest, step: "daemon.tick" }] },
  ] });

  const read = await watch.readOpsPullRequestWatchLines(dir);
  assert.equal(read.ok, true);
  assert.deepEqual(read.rawLines, [JSON.stringify(oldest), JSON.stringify(newer), JSON.stringify(live)]);
});
