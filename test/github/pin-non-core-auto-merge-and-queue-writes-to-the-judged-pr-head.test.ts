import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  armAutoMergeDetailed,
  armAutoMergeDetailedAsync,
  armAutoMergeAtOpen,
  armAutoMergeAtOpenAsync,
  realArmDeps,
  realArmDepsAsync,
  type ArmAttemptResult,
  type ArmDeps,
} from "#src/lib/arm-auto-merge.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { emptyHoldLedger } from "#test/helpers/empty-hold-ledger.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const HEAD = "1".repeat(40);
const MOVED = "2".repeat(40);
const PR = "https://github.com/example/product/pull/19865";
const TASK = "W1-T19865";
const paths = ["auto", "queue-auto", "queue-enqueue"] as const;
type ArmPath = (typeof paths)[number];

async function exercise(asyncMode: boolean, path: ArmPath, moved = false, atOpen = false) {
  const ledger = emptyHoldLedger();
  try {
    appendLedger(join(ledger.root, "state", "ledger.ndjson"), {
      run_id: "review-19865", task_id: TASK, step: "review.posted", lane: "review",
      state: "success", head_sha: HEAD, pr_url: PR, capped: false,
    });
    return await withGhShim([
      { when: "pulls/19865", stdout: JSON.stringify({ head: { sha: HEAD }, merged: false }) },
      ...(path === "queue-enqueue" ? [{ when: "--auto --squash", exit: 1, stderr: "Pull request is in clean status" }] : []),
      // The push wins after the last head read: gh must compare its precondition at the write.
      ...(moved ? [{ when: `--match-head-commit ${HEAD}`, exit: 1,
        stderr: `pull request head ${MOVED} does not match --match-head-commit ${HEAD}` }] : []),
    ], async (shim) => {
      const admissions: Array<string | undefined> = [];
      const depsFor = <A extends boolean>(real: ArmDeps<A>) => ({
        headSha: real.headSha,
        ledgerLines: real.ledgerLines,
        armAuto: real.armAuto,
        enqueue: real.enqueue,
        disableAuto: real.disableAuto,
        isMerged: real.isMerged,
        contributorAdmission: (_url: string, head?: string) => { admissions.push(head); },
        mergeQueue: () => path !== "auto",
        mergeDirect: () => assert.fail("the queue and arm paths must never merge directly"),
        say: () => {},
      });
      const sync = depsFor(realArmDeps(ledger.config));
      const awaited = depsFor(realArmDepsAsync(ledger.config));
      const result = await withLiveWritesAllowed(async (): Promise<ArmAttemptResult> => {
        if (atOpen) return { outcome: asyncMode
          ? await armAutoMergeAtOpenAsync(PR, awaited)
          : armAutoMergeAtOpen(PR, sync) };
        return asyncMode ? await armAutoMergeDetailedAsync(PR, TASK, awaited) : armAutoMergeDetailed(PR, TASK, sync);
      });
      return { result, admissions, calls: shim.calls(), writes: shim.calls().filter((call) => call.startsWith("pr merge ")) };
    });
  } finally {
    ledger.dispose();
  }
}

test("W1-T19865 criterion 1: non-core arm and enqueue writes carry the judged head", async () => {
  for (const asyncMode of [false, true]) for (const path of paths) {
    const { result, writes, admissions, calls } = await exercise(asyncMode, path);
    const label = `${asyncMode ? "async" : "sync"} ${path}`;
    assert.equal(result.outcome, "armed", label);
    assert.ok(calls.some((call) => call.includes("pulls/19865")), `${label}: the head came from REST`);
    assert.deepEqual(writes, [
      `pr merge ${PR} --auto --squash --match-head-commit ${HEAD}`,
      ...(path === "queue-enqueue" ? [`pr merge ${PR} --match-head-commit ${HEAD}`] : []),
    ], label);
    assert.deepEqual(admissions, path === "queue-enqueue" ? [HEAD, HEAD] : [HEAD], label);
  }
});

test("W1-T19865 criterion 2: moved heads are refused by non-core arm and enqueue writes", async () => {
  for (const asyncMode of [false, true]) for (const path of paths) {
    const { result, writes } = await exercise(asyncMode, path, true);
    const label = `${asyncMode ? "async" : "sync"} ${path}`;
    assert.equal(result.outcome, "arm-error-ignored", label);
    assert.match(result.error!, /does not match --match-head-commit/, label);
    assert.equal(writes.length, path === "queue-enqueue" ? 2 : 1, `${label}: the real write port was reached`);
    assert.ok(writes.every((call) => call.endsWith(`--match-head-commit ${HEAD}`)), label);
  }
});

test("at-open arm and queue writes preserve the existing behavior without a judged head", async () => {
  for (const asyncMode of [false, true]) for (const path of paths) {
    const { result, writes } = await exercise(asyncMode, path, false, true);
    assert.equal(result.outcome, "armed");
    assert.deepEqual(writes, [
      `pr merge ${PR} --auto --squash`,
      ...(path === "queue-enqueue" ? [`pr merge ${PR}`] : []),
    ]);
  }
});
