import { test } from "node:test";
import assert from "node:assert/strict";
import { retroRunFailedFields } from "#src/lib/daemon.js";
import { AutomatedRetroSubprocessError } from "#src/lib/retro-subprocess.js";

test("W1-T18731: daemon.retro_trigger.run_failed no longer recurs", () => {
  // The row now names the child's exit and stderr, so a recurrence is attributable to its cause.
  const e = new AutomatedRetroSubprocessError({ exitCode: 1, signal: null, stdoutTail: "", stderrTail: "retro PR is NOT plan-only" });
  const fields = retroRunFailedFields(e);
  assert.equal(fields.exit_code, 1);
  assert.equal(fields.stderr_tail, "retro PR is NOT plan-only");
});

test("W1-T18731: the symptom is still recorded when its failure occurs", () => {
  assert.deepEqual(retroRunFailedFields(new Error("boom")), { error: "boom" });
  assert.deepEqual(retroRunFailedFields("plain"), { error: "plain" });
  assert.equal(retroRunFailedFields(undefined).error, "undefined");
  const sig = new AutomatedRetroSubprocessError({ exitCode: null, signal: "SIGKILL", stdoutTail: "", stderrTail: "" });
  assert.equal(retroRunFailedFields(sig).signal, "SIGKILL");
  assert.match(String(retroRunFailedFields(sig).error), /SIGKILL/);
});
