import assert from "node:assert/strict";
import { test } from "node:test";
import { recheckFixDispatch, type FixDispatchEnvelope } from "#src/lib/sweep.js";

// W1-T17013: core PR 22327. A light boot pass read its view at 15:36:32, re-ran CI jobs itself at 15:38:39, and wrote a
// ci-log fix round for head 01e2ed02 at 16:28:21 while attempt 3 of that same run (16:07-16:53) was still running. The fix
// child's recheck read the PR, the task and the holds, never whether a CI run for the head was live.
const HEAD = "01e2ed0219601cf74ef142f73789a23f9c722801";
type Ports = Parameters<typeof recheckFixDispatch>[1];

function envelope(evidence: Partial<FixDispatchEnvelope["evidence"]> = {}): FixDispatchEnvelope {
  return {
    schema: 1, fixKey: `W1-T16279@${HEAD}`, decidedAtMs: Date.parse("2026-12-15T15:36:32Z"),
    pr: { prNumber: 22327, prUrl: "https://github.com/acme/remudero/pull/22327", taskId: "W1-T16279", headSha: HEAD,
      headRefName: "run-W1-T16279-1797338416129", reviewState: "none", checksState: "red", unmetCriteria: [], priorStrikes: 1,
      lastActivityAt: "2026-12-15T15:36:32.000Z", autoMergeArmed: false },
    evidence: { unmetCriteria: [], ciFailures: [{ name: "coverage-ratchet", conclusion: "FAILURE", logTail: "SHARD HANG" }], ...evidence },
  } as FixDispatchEnvelope;
}

function ports(live: boolean | undefined | "absent", reads: string[] = []): Ports {
  return {
    hold: () => undefined, log: () => {},
    readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
    readTask: () => ({ found: true, merged: false, retired: false }),
    ...(live === "absent" ? {} : { readLiveCiRun: async (sha: string) => { reads.push(sha); return live; } }),
  };
}

test("W1-T17013 criterion 1: a CI-red fix round refuses at act time while a CI run for its head is live", async () => {
  const reads: string[] = [];
  const result = await recheckFixDispatch(envelope(), ports(true, reads));
  assert.equal(result.ok, false);
  assert.match((result as { reason: string }).reason, /a CI run for 01e2ed02\w+ is queued or in progress/);
  assert.deepEqual(reads, [HEAD], "the live read names the head the round would repair");
});

test("W1-T17013 criterion 2: an unreadable live-run answer refuses; no live run, or a round not decided on CI, proceeds", async () => {
  const unreadable = await recheckFixDispatch(envelope(), ports(undefined));
  assert.equal(unreadable.ok, false);
  assert.match((unreadable as { reason: string }).reason, /could not be read/);
  assert.deepEqual(await recheckFixDispatch(envelope(), ports(false)), { ok: true });
  const reads: string[] = [];
  assert.deepEqual(await recheckFixDispatch(envelope({ ciFailures: [] }), ports(true, reads)), { ok: true },
    "a criteria or conflict round is not a CI red");
  assert.deepEqual(await recheckFixDispatch(envelope({ resumeCi: { state: "red" } as never }), ports(true, reads)), { ok: true },
    "a resumed CI wait is the round already waiting on that run");
  assert.deepEqual(reads, [], "neither reads the live run");
  assert.deepEqual(await recheckFixDispatch(envelope(), ports("absent")), { ok: true }, "a caller with no GitHub reads nothing");
});
