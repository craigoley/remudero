import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { runDaemon } from "#src/lib/daemon.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { serializeRetroDispatch } from "#src/lib/retro.js";
import { AutomatedRetroSubprocessError } from "#src/lib/retro-subprocess.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const RUN_FAILED = "daemon.retro_trigger.run_failed";

async function fireWhileLaneHeld(stderrTail?: string) {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-retro-lane-"));
  const lockPath = join(stateDir, "retro.lock");
  const holder = acquireDrainLock(lockPath);
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  let launches = 0;
  let complete = false;
  let polls = 0;
  try {
    await runDaemon(loadPlanFromYaml("[]", "retro lane fixture"), {
      ...hostIndependentDaemonDeps(),
      plainBackfill: { stateDir, readProposals: () => [] },
      refreshMerged: () => () => false,
      runOne: async () => assert.fail("the plan is empty"),
      sleep: async () => void (await nextTurn()),
      checkStop: () => complete || ++polls > 10 ? "fixture finished" : undefined,
      checkRetroTrigger: () => ({ fire: true, reason: "merges", mergesSinceMarker: 28, daysSinceMarker: 1 }),
      runRetroTrigger: async () => {
        launches++;
        const result = await serializeRetroDispatch(lockPath, async () => {
          if (stderrTail !== undefined) {
            throw new AutomatedRetroSubprocessError({ exitCode: 1, signal: null, stdoutTail: "", stderrTail });
          }
        });
        // The automated command exits 1 when it loses the real lane lock.
        if (result.kind === "inflight") {
          throw new AutomatedRetroSubprocessError({ exitCode: 1, signal: null, stdoutTail: "retro skipped", stderrTail: "" });
        }
        complete = true;
      },
      log: (step, fields = {}) => {
        rows.push({ step, fields });
        if (step === "daemon.retro_trigger.held") holder.release();
        if (step === RUN_FAILED) complete = true;
      },
    }, { pollIntervalMs: 1 });
    return { launches, rows };
  } finally {
    holder.release();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

test("W1-T20787: daemon.retro_trigger.run_failed no longer recurs", async () => {
  const { launches, rows } = await fireWhileLaneHeld();
  const steps = rows.map((row) => row.step);
  assert.equal(steps.includes(RUN_FAILED), false);
  assert.deepEqual(steps.filter((step) => step === "daemon.retro_trigger.held" || step === "retro_triggered"),
    ["daemon.retro_trigger.held", "retro_triggered"]);
  assert.equal(launches, 1);
});

test("W1-T20787: the symptom is still recorded when its failure occurs", async () => {
  const { launches, rows } = await fireWhileLaneHeld("retro preflight assertion failed");
  assert.equal(launches, 1);
  assert.deepEqual(rows.filter((row) => row.step === RUN_FAILED).map((row) => row.fields), [{
    error: "automated retro subprocess failed (exit 1)",
    exit_code: 1,
    stderr_tail: "retro preflight assertion failed",
  }]);
});
