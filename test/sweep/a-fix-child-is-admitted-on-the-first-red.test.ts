import assert from "node:assert/strict";
import { test } from "node:test";
import { newestFailureCompletion, recheckFixDispatch, type FixDispatchEnvelope } from "#src/lib/sweep.js";

// W1-T17633: a fix child was refused while the CI run that produced its red still ran other jobs (#23014, #23016 at
// 05:51-05:56Z 12-21, sweep.ts recheckFixDispatch). Only a run started after the red's newest failure decides it now.
const HEAD = "9d13747aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5";
type Ports = Parameters<typeof recheckFixDispatch>[1];

function envelope(completedAt: Array<string | undefined>): FixDispatchEnvelope {
  return {
    schema: 1, fixKey: `W1-T13976@${HEAD}`, decidedAtMs: Date.parse("2026-12-21T05:51:00Z"),
    pr: { prNumber: 23014, prUrl: "https://github.com/acme/remudero/pull/23014", taskId: "W1-T13976", headSha: HEAD,
      headRefName: "run-W1-T13976-1797830000000", reviewState: "none", checksState: "red", unmetCriteria: [], priorStrikes: 0,
      lastActivityAt: "2026-12-21T05:51:00.000Z", autoMergeArmed: false },
    evidence: { unmetCriteria: [], ciFailures: completedAt.map((at, i) => ({ name: `ci-shard (${i + 1}/8)`, conclusion: "FAILURE",
      logTail: "not ok", ...(at === undefined ? {} : { completedAt: at }) })) },
  } as FixDispatchEnvelope;
}

function ports(live: (startedAfter?: string) => boolean | undefined, reads: Array<string | undefined>): Ports {
  return {
    hold: () => undefined, log: () => {},
    readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
    readTask: () => ({ found: true, merged: false, retired: false }),
    readLiveCiRun: async (_sha: string, startedAfter?: string) => { reads.push(startedAfter); return live(startedAfter); },
  };
}

test("W1-T17633 criterion 1: the recheck asks only about a run started after the red's newest failure, and admits on the first red", async () => {
  const reads: Array<string | undefined> = [];
  const result = await recheckFixDispatch(envelope(["2026-12-21T05:41:00Z", "2026-12-21T05:50:30Z"]),
    ports((after) => after === undefined, reads));
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(reads, ["2026-12-21T05:50:30Z"]);
});

test("W1-T17633 criterion 2: a later live run, an unreadable answer, or a red with no completion time still refuses", async () => {
  const later = await recheckFixDispatch(envelope(["2026-12-21T05:50:30Z"]), ports(() => true, []));
  assert.equal(later.ok, false);
  assert.match((later as { reason: string }).reason, /a CI run for 9d13747\w+ is queued or in progress/);
  const unreadable = await recheckFixDispatch(envelope(["2026-12-21T05:50:30Z"]), ports(() => undefined, []));
  assert.match((unreadable as { reason: string }).reason, /could not be read/);
  const reads: Array<string | undefined> = [];
  const undated = await recheckFixDispatch(envelope(["2026-12-21T05:50:30Z", undefined]), ports((after) => after === undefined, reads));
  assert.equal(undated.ok, false, "a failure with no completion time counts every live run, as before");
  assert.deepEqual(reads, [undefined]);
});

test("W1-T17633: newestFailureCompletion takes the newest time and gives none for an undated or unparsable failure", () => {
  assert.equal(newestFailureCompletion([{ completedAt: "2026-12-21T05:50:30Z" }, { completedAt: "2026-12-21T05:41:00Z" }]),
    "2026-12-21T05:50:30Z");
  assert.equal(newestFailureCompletion([]), undefined);
  assert.equal(newestFailureCompletion([{ completedAt: "garbage" }]), undefined);
  assert.equal(newestFailureCompletion([{}]), undefined);
});
