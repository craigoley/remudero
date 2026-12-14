/**
 * W1-T16876 — a silent review claim is judged by the measured bound of the phase its newest beat named, when that phase
 * has the gap sample and its bound is the tighter one; it is never held longer than the all-phase bound.
 *
 * MEASURED 2026-12-14 (host ledger, 14 days, settled runs): all-phase bound 206 min (n=753), set by claimed-phase gaps
 * (p99 118 min); judge gaps p99 9.8 min (n=382), proofs p99 8.7 min (n=120). A judge that stopped writing was held 206 min.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewClaimBeatText, reviewClaimHeartbeat, reviewClaimHeartbeats, REVIEW_HEARTBEAT_SILENCE_FLOOR_MS } from "#src/lib/review.js";
import { heartbeatRetryView, type OpenPrView } from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-14T03:00:00.000Z");
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
const HEAD = "a".repeat(40);
const LIVE = "review-PR22209-1797209916919";

/** `count` settled runs, each beating `phase` then a next phase `gapMinutes` later, then standing down. */
function settledRuns(prefix: string, count: number, phase: string, gapMinutes: number, startAgo = 2_000): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < count; r++) {
    const run = `${prefix}-${r}`, head = `${String(r).padStart(4, "0")}${"e".repeat(36)}`;
    rows.push({ ts: at(startAgo), step: "review.heartbeat", run_id: run, head_sha: head, phase });
    rows.push({ ts: at(startAgo - gapMinutes), step: "review.heartbeat", run_id: run, head_sha: head, phase: "posting" });
    rows.push({ ts: at(startAgo - gapMinutes), step: "review.stood_down", run_id: run, head_sha: head, reason: "test" });
  }
  return rows;
}
const liveBeat = (phase: string, minutesAgo: number) =>
  ({ ts: at(minutesAgo), step: "review.heartbeat", run_id: LIVE, head_sha: HEAD, phase });

const history = [...settledRuns("judge", 40, "judge", 2), ...settledRuns("claimed", 25, "claimed", 100)];

test("W1-T16876 criterion 1: a claim silent past its own phase's bound is silent, though the all-phase bound would hold it", () => {
  const heartbeats = reviewClaimHeartbeats([...history, liveBeat("judge", 30)], NOW);
  assert.ok(heartbeats.boundMs! >= 200 * 60_000, "the all-phase bound is set by the long claimed-phase gaps");
  const beat = reviewClaimHeartbeat(heartbeats, LIVE, HEAD, NOW);
  assert.equal(beat?.state, "silent");
  assert.equal(beat?.state === "silent" && beat.boundMs, REVIEW_HEARTBEAT_SILENCE_FLOOR_MS);
  assert.equal(reviewClaimBeatText(beat!), "heartbeat silent 30m (judge bound 5m, n=40)");
  const pr = { reviewState: "pending", headSha: HEAD, reviewPendingStatusRunId: LIVE } as unknown as OpenPrView;
  assert.equal(heartbeatRetryView(pr, heartbeats, NOW).reviewPendingOwnerGone, "heartbeat-silent");
});

test("W1-T16876 criterion 2: a claim in a phase whose own gaps are long keeps the all-phase bound and stays fresh", () => {
  const heartbeats = reviewClaimHeartbeats([...history, liveBeat("claimed", 30)], NOW);
  const beat = reviewClaimHeartbeat(heartbeats, LIVE, HEAD, NOW);
  assert.equal(beat?.state, "fresh");
  assert.equal(beat?.state === "fresh" && beat.boundMs, heartbeats.boundMs);
});

test("W1-T16876 criterion 3: a phase below the gap sample, or with no phase, is judged by the all-phase bound", () => {
  const few = [...history, ...settledRuns("proofs", 19, "proofs", 1)];
  for (const live of [liveBeat("proofs", 30), { ...liveBeat("", 30), phase: undefined }]) {
    const beat = reviewClaimHeartbeat(reviewClaimHeartbeats([...few, live], NOW), LIVE, HEAD, NOW);
    assert.equal(beat?.state, "fresh");
    assert.equal(beat?.state === "fresh" && beat.phase, undefined);
  }
});

test("W1-T16876 criterion 4: invariant never-held-longer — a phase whose own bound exceeds the all-phase bound uses the all-phase bound", () => {
  const rows = [...settledRuns("judge", 200, "judge", 2), ...settledRuns("proofs-a", 18, "proofs", 10), ...settledRuns("proofs-b", 2, "proofs", 60)];
  const heartbeats = reviewClaimHeartbeats([...rows, liveBeat("proofs", 30)], NOW);
  assert.equal(heartbeats.phaseBounds.get("proofs")?.boundMs, 120 * 60_000);
  assert.equal(heartbeats.boundMs, 20 * 60_000);
  const beat = reviewClaimHeartbeat(heartbeats, LIVE, HEAD, NOW);
  assert.equal(beat?.state, "silent");
  assert.equal(beat?.state === "silent" && beat.boundMs, 20 * 60_000);
});
