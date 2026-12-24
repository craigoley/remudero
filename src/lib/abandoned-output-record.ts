import type { Config } from "./config.js";
import { ledgerPathFor } from "./ledger-path.js";
import { appendLedger } from "./ledger.js";
import type { AbandonedOutput } from "./worker-containment.js";

/** W1-T18569: the harness closed an exited worker's output because it never ended by itself; the row names the run. */
export function recordAbandonedOutput(
  config: Config, args: { runId?: string; taskId?: string }, provider: "claude" | "codex", output: AbandonedOutput,
): void {
  try {
    appendLedger(ledgerPathFor(config), {
      run_id: args.runId ?? "unattributed", task_id: args.taskId ?? "unattributed", step: "worker.output_abandoned", provider,
      exit_code: output.exitCode, signal: output.signal, waited_ms: output.waitedMs, quiet_ms: output.quietMs, bytes_read: output.bytesRead,
    });
  } catch (error) {
    // Reason: the run goes on without its row; a ledger that cannot be written must not become an unhandled rejection.
    process.stderr.write(`worker.output_abandoned not recorded for ${args.runId ?? "unattributed"}: ${String(error)}\n`);
  }
}
