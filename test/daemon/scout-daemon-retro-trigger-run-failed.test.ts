import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { retroRunFailedFields } from "#src/lib/daemon.js";
import { AutomatedRetroSubprocessError, RETRO_YIELD_EXIT_CODE, runAutomatedRetroSubprocess } from "#src/lib/retro-subprocess.js";
import type { ContainedProcess } from "#src/lib/worker-containment.js";

/** One daemon-fired retro whose child ends with `code`, and the rows it leaves: its own and the daemon's failure row. */
async function firedRetro(code: number): Promise<{ step: string; [field: string]: unknown }[]> {
  const rows: { step: string; [field: string]: unknown }[] = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true });
  await runAutomatedRetroSubprocess({ fire: true, reason: "merges", mergesSinceMarker: 28, daysSinceMarker: 0.3, followupsPending: 0 }, {
    spawn: () => {
      queueMicrotask(() => child.emit("exit", code, null));
      return { process: child, pid: process.pid + 20_000 } as unknown as ContainedProcess;
    },
    teardown: () => {},
    log: (step, extra = {}) => rows.push({ step, ...extra }),
  }).catch((e: unknown) => rows.push({ step: "daemon.retro_trigger.run_failed", ...retroRunFailedFields(e) }));
  return rows;
}

test("W1-T18731: daemon.retro_trigger.run_failed no longer recurs", async () => {
  // The cause: a retro that made way for a container recycle exited 1, as a failed one does. That was 6 of the 10 rows in
  // the week to 2026-12-25. Its trigger runs it again after the restart. The other rows were retros that did fail.
  const yielded = await firedRetro(RETRO_YIELD_EXIT_CODE);
  const terminal = yielded.find((row) => row.step === "daemon.retro_subprocess.terminal");
  assert.deepEqual([terminal?.outcome, terminal?.handoff_reason], ["handed_off", "recycle_yield"]);
  assert.equal(yielded.some((row) => row.step === "daemon.retro_trigger.run_failed"), false);

  // A retro that did fail still leaves the row, and the row names the child's exit.
  const failed = (await firedRetro(1)).find((row) => row.step === "daemon.retro_trigger.run_failed");
  assert.equal(failed?.exit_code, 1);
});

test("W1-T18731: the symptom is still recorded when its failure occurs", () => {
  assert.deepEqual(retroRunFailedFields(new Error("boom")), { error: "boom" });
  assert.deepEqual(retroRunFailedFields("plain"), { error: "plain" });
  assert.equal(retroRunFailedFields(undefined).error, "undefined");
  const sig = new AutomatedRetroSubprocessError({ exitCode: null, signal: "SIGKILL", stdoutTail: "", stderrTail: "" });
  assert.equal(retroRunFailedFields(sig).signal, "SIGKILL");
  assert.match(String(retroRunFailedFields(sig).error), /SIGKILL/);
});
