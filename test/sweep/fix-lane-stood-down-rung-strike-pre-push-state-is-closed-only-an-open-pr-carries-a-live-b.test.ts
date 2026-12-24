import assert from "node:assert/strict";
import { test } from "node:test";

import { fixSeedRead, type FixRungInputs } from "#src/lib/sweep.js";

const HEAD = "a".repeat(40);
const RUN = "run-1";
const TASK = "PR-77";
const CLOSED = "state is CLOSED (only an OPEN PR carries a live block)";
const seed = { step: "sweep.disposed", pr_number: 77, head_sha: HEAD, task_id: "SWEEP", run_id: RUN,
  disposition: "blocked-fixable", acted: true, ts: "2026-10-21T03:49:00.000Z" };
const dispatch = { step: "fix.dispatch", task_id: TASK, head_sha: HEAD, run_id: RUN, ts: "2026-10-21T03:49:01.000Z" };
const standDown = (reason: string, site = "rung.strike.pre_push") => ({ step: "fix.stood_down", task_id: TASK, head_sha: HEAD,
  run_id: RUN, site, reason, read_head_sha: HEAD, ts: "2026-10-21T04:22:00.000Z" });
const current: FixRungInputs = { headSha: HEAD };
const read = (reason: string, site?: string) =>
  fixSeedRead([seed, dispatch, standDown(reason, site)], { prNumber: 77, headSha: HEAD }, RUN, current)?.kind;

test("W1-T18501: fix-lane-stood-down-rung-strike-pre-push-state-is-closed-only-an-open-pr-carries-a-live-b clears without a person", () => {
  assert.equal(read(CLOSED), "ended");
  assert.equal(read("state is MERGED (only an OPEN PR carries a live block)"), "ended");
});

test("W1-T18501: fix-lane-stood-down-rung-strike-pre-push-state-is-closed-only-an-open-pr-carries-a-live-b leaves other blockers held", () => {
  assert.equal(read("the gate printed different hand-offs"), "held");
  assert.equal(read(CLOSED, "rung.strike"), "ended");
  assert.equal(read("state is OPEN (only an OPEN PR carries a live block)"), "held");
});
