import assert from "node:assert/strict";
import { test } from "node:test";

import * as arm from "#src/lib/arm-auto-merge.js";

const PR_URL = "https://github.com/acme/widget/pull/7";
const HEAD = "a".repeat(40);
const MAIN = "b".repeat(40);

/** One arm of a green, passed pull request whose own file main changed, with every write and the check counted. */
async function pass(isMerged: () => boolean, verdict: "pass" | "running" = "running") {
  const calls = { checks: 0, merges: 0, arms: 0, updates: 0, mergeReads: 0 };
  const said: string[] = [];
  const deps = {
    armAuto: () => { calls.arms++; throw new Error("Pull request is in clean status"); },
    mergeDirect: () => { calls.merges++; },
    updateBranch: () => { calls.updates++; },
    isMerged: () => { calls.mergeReads++; return isMerged(); },
    headSha: () => HEAD,
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 3, mergeableState: "clean" }),
    readOwnFiles: () => ({ prFiles: ["src/a.ts"], mainFiles: { files: ["src/a.ts"] } }),
    checksGreenReviewed: true,
    judgeMergedHead: () => { calls.checks++; return { verdict, headSha: HEAD, mainSha: MAIN, suites: 1, reason: "the merge with main is being checked" }; },
    mergedHeadMoved: () => undefined,
    say: (line: string) => { said.push(line); },
  } as unknown as arm.ArmDeps<true>;
  const result = await arm.attemptArmAsync(PR_URL, deps, HEAD);
  return { result, calls, said: said.join("\n") };
}

test("W1-T18171 criterion 1: a pull request that merged since the list was read is reported as merged, and no check starts for it", async () => {
  const { result, calls } = await pass(() => true);
  assert.equal(result.outcome, "direct-merged");
  assert.equal(result.directMergePreflight?.mergedBeforeUpdate, true);
  assert.deepEqual([calls.checks, calls.merges, calls.arms, calls.updates], [0, 0, 0, 0]);
});

test("W1-T18171 criterion 2: invariant:open-pull-request-still-checked — an open pull request, or one whose merge state cannot be read, is still checked before it merges", async (t) => {
  const unread = (): boolean => { throw new Error("read timed out"); };
  for (const [name, isMerged] of [["open", () => false], ["unread", unread]] as const) {
    await t.test(name, async () => {
      const { result, calls } = await pass(isMerged);
      assert.equal(result.outcome, "direct-merge-preflight-refused");
      assert.deepEqual([calls.checks, calls.merges, calls.arms, calls.updates], [1, 0, 0, 0]);
      assert.equal(result.directMergePreflight?.reason, "merged_head_check_running");
    });
  }
  await t.test("an open one whose check passes goes on to its merge", async () => {
    const { calls } = await pass(() => false, "pass");
    assert.deepEqual([calls.checks, calls.updates, calls.arms + calls.merges > 0], [1, 0, true]);
  });
});
