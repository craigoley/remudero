import assert from "node:assert/strict";
import test from "node:test";

import { updateBranchViaGh } from "#src/run-task.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  DEFAULT_SWEEP_POLICY,
  runLightPassReadyRefresh,
  runSweep,
  type OpenPrView,
  type SweepDeps,
} from "#src/lib/sweep.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const NOW = 1_800_000_000_000;
const FILE = "src/mine.ts";

test("an unclassified update-branch refusal reaches the sweep catch with stderr", async () => {
  for (const stderr of [
    "gh: head ref does not exist (HTTP 422)",
    "gh: Validation Failed (HTTP 422)\nupdate refused by the server",
    "gh: Service Unavailable (HTTP 503)",
  ]) {
    for (const mode of ["full", "light"] as const) {
      const rows: Record<string, unknown>[] = [];
      const requests: Record<string, unknown>[] = [];
      const caught: unknown[] = [];
      const failures: string[] = [];
      const pr: OpenPrView = {
        prNumber: 7,
        prUrl: "https://github.com/acme/remudero/pull/7",
        taskId: "W1-T15879",
        headSha: "d00d",
        reviewState: "success",
        checksState: "green",
        unmetCriteria: [],
        priorStrikes: 0,
        lastActivityAt: new Date(NOW - 3_600_000).toISOString(),
        autoMergeArmed: mode === "light",
        mergeState: mode === "full" ? "behind" : "clean",
        changedFiles: [FILE],
      };
      const updateBranch: NonNullable<SweepDeps["updateBranch"]> = async (target, onFailure) => {
        try {
          return await updateBranchViaGh(target, (row) => { requests.push(row); }, (error) => {
            failures.push(error);
            onFailure?.(error);
          });
        } catch (error) {
          caught.push(error);
          throw error;
        }
      };
      const deps: SweepDeps = {
        arm: () => {},
        close: () => {},
        dispatchFix: () => {},
        escalate: () => {},
        ledgerPath: "/nonexistent-rmd-w1-t15879/ledger.ndjson",
        runId: "SWEEP-W1-T15879",
        now: () => NOW,
        readLedger: () => [],
        appendLine: (_path, row) => { rows.push(row); },
        readLiveState: (target) => ({ ok: true, state: "OPEN", headSha: target.headSha }),
        behindMainByPr: new Map([[pr.prNumber, mode === "full" ? 17 : 2]]),
        baseChangedFilesByPr: new Map([[pr.prNumber, { files: [FILE], truncated: false }]]),
        updateBranch,
      };
      await withGhShim([{ when: "update-branch", stderr, exit: 1 }], async (shim) => {
        await withLiveWritesAllowed(async () => {
          if (mode === "full") {
            await runSweep([pr], deps, { ...DEFAULT_SWEEP_POLICY,
              reviewWaitingBranchRefreshEnabled: true, reviewWaitingBranchRefreshThreshold: 10 });
          } else {
            assert.equal(await runLightPassReadyRefresh([pr], deps, DEFAULT_SWEEP_POLICY), pr.prNumber);
          }
        });
        assert.deepEqual(shim.calls(), [
          "api --method PUT repos/acme/remudero/pulls/7/update-branch -f expected_head_sha=d00d",
        ]);
      });
      assert.equal(caught.length, 1, `${mode}: the gateway must reject to reach the sweep catch`);
      assert.ok(caught[0] instanceof Error);
      assert.equal(caught[0].message, `${stderr}\n`);
      assert.deepEqual(failures, [`${stderr}\n`]);
      assert.deepEqual(requests.map((row) => [row.outcome, row.error]), [["error", stderr.split("\n")[0]]]);
      const refresh = rows.filter((row) => String(row.step).startsWith("sweep.update_branch."));
      const gone = stderr.includes("head ref does not exist");
      assert.deepEqual(refresh.map((row) => row.step), [
        "sweep.update_branch.attempted",
        gone ? "sweep.update_branch.skipped_not_open" : "sweep.update_branch.error",
      ]);
      assert.equal(refresh[1]?.error, `${stderr}\n`);
      assert.equal(refresh[1]?.reason, gone ? "head ref deleted" : undefined);
      assert.equal(refresh[1]?.update_reason, mode === "full" ? "distance-overlap" : "ready-overlap");
      assert.equal(refresh[1]?.source, mode === "light" ? "light_pass" : undefined);
    }
  }
});
