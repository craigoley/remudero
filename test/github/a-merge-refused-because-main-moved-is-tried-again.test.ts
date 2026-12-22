// W1-T17874 — #23148 was green and passed when `gh pr merge --auto` answered "Base branch was modified. Review and try the
// merge again": another PR had landed one second before. The arm gave up, and before the next pass a merge expired the review.
// W1-T11259 retries the same refusal on the REST merge only. The arm call now starts over in the same pass, with every check.
import assert from "node:assert/strict";
import test from "node:test";

import { ARM_BASE_MOVED_MAX_RETRIES, attemptArm, attemptArmAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";

const PR = "https://github.com/craigoley/remudero/pull/23148";
const HEAD = "1f8d846fc832e84bd6e15e1e3d3edceed2126af2";
const BASE_MOVED = "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";

type Deps = Parameters<typeof attemptArm>[1];

/** An arm whose first calls are refused with `refusals`; a later call lands. */
function scene(refusals: string[], over: Partial<Deps> = {}) {
  const said: string[] = [];
  const slept: number[] = [];
  const count = { arm: 0, facts: 0, hold: 0, direct: 0 };
  const deps = {
    armAuto: () => {
      const refusal = refusals[count.arm++];
      if (refusal !== undefined) throw Object.assign(new Error("boom"), { stderr: refusal });
    },
    mergeDirect: () => void count.direct++,
    isMerged: () => false,
    say: (m: string) => void said.push(m),
    headSha: () => HEAD,
    readMergeFacts: () => {
      count.facts++;
      return { mergeable: "MERGEABLE", behindBy: 0, mergeableState: "clean" };
    },
    readOwnFiles: () => ({ prFiles: ["src/a.ts"], mainFiles: { files: [], truncated: false } }),
    updateBranch: () => ({ ok: true }),
    taskHold: () => {
      count.hold++;
      return { outcome: "clear" };
    },
    sleepSync: (ms: number) => void slept.push(ms),
    ...over,
  } as unknown as Deps;
  return { deps, said, slept, count };
}

test("W1-T17874 criterion 1: a merge refused because main moved is tried again in the same pass and lands", async () => {
  const s = scene([BASE_MOVED]);
  assert.equal(attemptArm(PR, s.deps, HEAD).outcome, "armed");
  assert.equal(s.count.arm, 2, "one refused call, one that lands");
  assert.equal(s.slept.length, 1);
  assert.ok(s.said.some((m) => m.includes("automerge.arm_base_moved_retry")), JSON.stringify(s.said));

  const a = scene([BASE_MOVED]);
  const waits: number[] = [];
  const asyncDeps = { ...a.deps, sleep: async (ms: number) => void waits.push(ms) } as unknown as Pick<ArmDeps<true>, "armAuto" | "mergeDirect" | "isMerged" | "say">;
  assert.equal((await attemptArmAsync(PR, asyncDeps, HEAD)).outcome, "armed", "the sweep's own async form retries too");
  assert.equal(waits.length, 1);
});

test("W1-T17874 criterion 2: each new try reads the holds and the merge facts again and obeys them", () => {
  const again = scene([BASE_MOVED]);
  attemptArm(PR, again.deps, HEAD);
  const once = scene([]);
  attemptArm(PR, once.deps, HEAD);
  assert.equal(again.count.facts, 2 * once.count.facts, "every fact is read again");
  assert.equal(again.count.hold, 2 * once.count.hold, "every hold is read again");

  let refused = false;
  const held = scene([BASE_MOVED], {
    taskHold: (() => refused ? { outcome: "held", taskId: "W1-T17754" } : { outcome: "clear" }) as never,
    sleepSync: () => { refused = true; },
  });
  assert.equal(attemptArm(PR, held.deps, HEAD).outcome, "hold-refused", "a hold set while the call failed stops the new try");
  assert.equal(held.count.arm, 1);

  let updates = 0;
  let reads = 0;
  const refresh = scene([BASE_MOVED], {
    readMergeFacts: (() => ({ mergeable: "MERGEABLE", mergeableState: "clean", behindBy: reads++ === 0 ? 0 : 1 })) as never,
    readOwnFiles: (() => ({ prFiles: ["src/a.ts"], mainFiles: { files: ["src/a.ts"], truncated: false } })) as never,
    updateBranch: (() => { updates++; return { ok: true }; }) as never,
  });
  const outcome = attemptArm(PR, refresh.deps, HEAD).outcome;
  assert.equal(refresh.count.arm, 1, `the main that moved changed the PR's own file, so it is not merged: ${outcome}`);
  assert.equal(updates, 1, "it is refreshed instead");
});

test("W1-T17874 criterion 3: invariant:retries-stay-bounded — the tries stop at the bound, a landed merge is not tried again, and other errors are not retried", () => {
  const always = scene(Array.from({ length: 9 }, () => BASE_MOVED));
  const last = attemptArm(PR, always.deps, HEAD);
  assert.equal(last.outcome, "arm-error-ignored");
  assert.equal(last.error, BASE_MOVED);
  assert.equal(always.count.arm, 1 + ARM_BASE_MOVED_MAX_RETRIES);

  const landed = scene([BASE_MOVED], { isMerged: () => true });
  assert.equal(attemptArm(PR, landed.deps, HEAD).outcome, "direct-merged");
  assert.equal(landed.count.arm, 1);

  const unread = scene([BASE_MOVED], { isMerged: () => { throw new Error("HTTP 502"); } });
  assert.equal(attemptArm(PR, unread.deps, HEAD).outcome, "arm-error-ignored");
  assert.equal(unread.count.arm, 1);
  assert.ok(unread.said.some((m) => m.includes("HTTP 502")), JSON.stringify(unread.said));

  const other = scene(["HTTP 403: Resource not accessible by integration"]);
  assert.equal(attemptArm(PR, other.deps, HEAD).outcome, "arm-error-ignored");
  assert.equal(other.count.arm, 1);
});
