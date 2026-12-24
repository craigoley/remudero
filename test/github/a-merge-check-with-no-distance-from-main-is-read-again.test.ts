import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attemptArmAsync, PLAN_PR_UNKNOWN_MAX_REREADS, REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS, type ArmDeps,
} from "#src/lib/arm-auto-merge.js";

// W1-T17812 — OBSERVED 2026-12-22 on core #23100: it passed its review at 01:48:54Z, and at 01:52:10Z the merge check got no
// mergeability and no distance from main. It refused at once. By 01:55:25Z main's review code had advanced and the pass was
// out of date, so a clean pull request went back to the line for a second review.

type Facts = Awaited<ReturnType<NonNullable<ArmDeps<true>["readMergeFacts"]>>>;
const PR = "https://github.com/acme/remudero/pull/23100";
const HEAD = "a1d06fd66".padEnd(40, "0");
const CLEAN: Facts = { mergeable: "MERGEABLE", behindBy: 7, mergeableState: "clean" };

function harness(answers: Facts[]) {
  const calls: string[] = [];
  const slept: number[] = [];
  const said: string[] = [];
  const deps: ArmDeps<true> = {
    headSha: async () => HEAD, ledgerLines: () => [], readPlanTouch: () => "untouched",
    readMergeFacts: async () => { calls.push("facts"); return answers.length > 1 ? answers.shift()! : answers[0]!; },
    readOwnFiles: async () => ({ prFiles: ["src/a.ts"], mainFiles: { files: ["src/b.ts"], truncated: false } }),
    updateBranch: async () => { calls.push("update"); return { ok: true }; },
    armAuto: async () => { calls.push("arm"); }, mergeDirect: async () => { calls.push("merge"); }, disableAuto: async () => {},
    sleep: async (ms) => { slept.push(ms); }, say: (line) => { said.push(line); },
  };
  return { deps, calls, slept, said };
}

test("W1-T17812 criterion 1: a passed head whose first merge check gives no distance from main is read again and armed in the same pass", async () => {
  const h = harness([{}, CLEAN]);
  assert.equal((await attemptArmAsync(PR, h.deps, HEAD)).outcome, "armed");
  assert.deepEqual(h.calls, ["facts", "facts", "arm"]);
  assert.deepEqual(h.slept, [REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS]);
  assert.match(h.said.join("\n"), /direct_merge_preflight_reread \(W1-T17812\): behind_by unread; re-read 1\/3/);
});

test("W1-T17812 criterion 2: invariant:unread-distance-never-arms — a distance that stays unread is refused after three more reads and nothing is armed", async () => {
  const h = harness([{}]);
  const result = await attemptArmAsync(PR, h.deps, HEAD);
  assert.equal(result.outcome, "direct-merge-preflight-refused");
  assert.equal(result.directMergePreflight?.remedy, "retry-later");
  assert.deepEqual(h.calls, Array.from({ length: 1 + PLAN_PR_UNKNOWN_MAX_REREADS }, () => "facts"));
});

test("W1-T17812 criterion 3: a merge check that gives a distance is read once, as before", async () => {
  for (const facts of [CLEAN, { ...CLEAN, behindBy: 0 }]) {
    const h = harness([facts]);
    assert.equal((await attemptArmAsync(PR, h.deps, HEAD)).outcome, "armed");
    assert.deepEqual(h.calls, ["facts", "arm"]);
    assert.deepEqual(h.slept, []);
  }
});
