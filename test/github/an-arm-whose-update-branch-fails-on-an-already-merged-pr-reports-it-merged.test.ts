import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptArm, attemptArmAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { judgeMergedRatchets } from "#src/lib/merged-ratchet-verdict.js";

const PR = "https://github.com/craigoley/remudero/pull/16173";
const HEAD = "reviewed-head";
const UPDATE_ERROR = "GitHub update-branch failed: pull request is closed";
const FILE = "src/run-task.ts";
const BASELINE = "scripts/clock-signature-baseline.json";
const crossing = judgeMergedRatchets({
  mainSha: "main-tip",
  headSha: HEAD,
  changed: [FILE],
  measuredFiles: [FILE],
  populationFiles: [FILE],
  readMerged: (path) => path === FILE ? "Date.now();\nDate.now();\n" :
    path === BASELINE ? JSON.stringify({ [FILE]: { dateNow: 1, legacy: 0, newDate: 0 } }) : null,
  readMain: (path) => path === FILE ? "Date.now();\n" :
    path === BASELINE ? JSON.stringify({ [FILE]: { dateNow: 1, legacy: 0, newDate: 0 } }) : null,
});

function scene(path: "preflight" | "ratchet") {
  const calls: string[] = [];
  const said: string[] = [];
  const deps: ArmDeps = {
    headSha: () => HEAD,
    ledgerLines: () => [],
    armAuto: () => { throw new Error("Pull request is in clean status"); },
    mergeDirect: () => { assert.fail("a failed update must stop before a direct merge"); },
    disableAuto: () => { assert.fail("the arm must not disable auto-merge"); },
    say: (line) => { said.push(line); },
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 3, mergeableState: "behind" }),
    updateBranch: (url) => {
      assert.equal(url, PR);
      calls.push("update");
      return { ok: false, error: UPDATE_ERROR };
    },
    ...(path === "ratchet" ? { readMergedRatchets: () => crossing } : {}),
  };
  return { deps, calls, said };
}

for (const path of ["preflight", "ratchet"] as const) {
  for (const async of [false, true]) {
    const mode = `${path}, ${async ? "async" : "sync"}`;
    const run = (deps: ArmDeps<true>) => async ? attemptArmAsync(PR, deps, HEAD) :
      attemptArm(PR, deps as Parameters<typeof attemptArm>[1], HEAD);

    for (const throws of [false, true]) {
      test(`an update-branch failure on a merged PR reports it merged (${mode}, update ${throws ? "throws" : "returns false"})`, async () => {
        const s = scene(path);
        const deps: ArmDeps<true> = {
          ...s.deps,
          updateBranch: async ? async (url) => {
            s.deps.updateBranch!(url);
            if (throws) throw new Error(UPDATE_ERROR);
            return { ok: false, error: UPDATE_ERROR };
          } : (url) => {
            s.deps.updateBranch!(url);
            if (throws) throw new Error(UPDATE_ERROR);
            return { ok: false, error: UPDATE_ERROR };
          },
          isMerged: (url) => {
            assert.equal(url, PR);
            s.calls.push("isMerged");
            return async ? Promise.resolve(true) : true;
          },
        };
        const result = await run(deps);
        assert.equal(result.outcome, "direct-merged");
        assert.equal(result.directMergePreflight?.mergedBeforeUpdate, true);
        assert.equal(result.directMergePreflight?.error, UPDATE_ERROR);
        assert.equal(result.directMergePreflight?.priorHeadSha, HEAD);
        assert.deepEqual(s.calls, ["update", "isMerged"]);
        assert.ok(s.said.some((line) => line.includes("merged before the update") && line.includes(PR)));
        assert.ok(s.said.every((line) => !line.includes("automerge.direct_merge_update_failed")));
        if (path === "ratchet") {
          assert.equal(result.directMergePreflight?.reason, "ratchet_collision");
          assert.deepEqual(result.directMergePreflight?.ratchetJudge, crossing);
        } else {
          assert.equal(result.directMergePreflight?.behindBy, 3);
        }
      });
    }

    test(`an update-branch failure on an open PR still fails the arm (${mode})`, async () => {
      const s = scene(path);
      const result = await run({ ...s.deps, isMerged: () => {
        s.calls.push("isMerged");
        return async ? Promise.resolve(false) : false;
      } });
      assert.equal(result.outcome, "direct-merge-update-failed");
      assert.equal(result.directMergePreflight?.error, UPDATE_ERROR);
      assert.equal(result.directMergePreflight?.mergedBeforeUpdate, undefined);
      assert.deepEqual(s.calls, ["update", "isMerged"]);
      assert.ok(s.said.some((line) => line.includes("automerge.direct_merge_update_failed") && line.includes(UPDATE_ERROR)));
    });

    for (const read of ["unwired", "throws", ...(async ? ["rejects"] : [])]) {
      test(`W1-T16173 criterion 3: an unconfirmed merge stays failed (${mode}, read ${read})`, async () => {
        const s = scene(path);
        const deps: ArmDeps<true> = { ...s.deps };
        if (read !== "unwired") deps.isMerged = () => {
          s.calls.push("isMerged");
          if (read === "rejects") return Promise.reject(new Error("merge read unavailable"));
          throw new Error("merge read unavailable");
        };
        const result = await run(deps);
        assert.equal(result.outcome, "direct-merge-update-failed");
        assert.equal(result.directMergePreflight?.error, UPDATE_ERROR);
        assert.equal(result.directMergePreflight?.mergedBeforeUpdate, undefined);
        assert.deepEqual(s.calls, read === "unwired" ? ["update"] : ["update", "isMerged"]);
        assert.ok(s.said.some((line) => line.includes("automerge.direct_merge_update_failed")));
        if (read !== "unwired") {
          assert.ok(s.said.some((line) => line.includes("merge read unavailable") && line.includes("merge unconfirmed")));
        }
      });
    }
  }
}
