/**
 * lib/ledger-step-blocks-worker.ts — W1-T19742: the daemon builds the shared step blocks of the ledger archives in a worker
 * thread. A reader that finds an archive without its file asks for a pass; at most one runs, and the reader never waits for it.
 */
import { SHARE_ENV, isMainThread, parentPort, workerData } from "node:worker_threads";

import { startWorker } from "./child-entry-argv.js";
import type { Clock } from "./clock.js";
import { buildMissedStepBlocks, runStepBlocksPass, type StepBlocksPass } from "./ledger-step-blocks.js";
import { threadName } from "./thread-names.js";

const KIND = "remudero-ledger-step-blocks";
/** The row each pass writes: what it built and compared, or the `error` that ended it. */
export const LEDGER_STEP_BLOCKS_STEP = "ledger.step_blocks";
/** How long a pass goes on starting archives. One takes about half a CPU second. */
const PASS_BUDGET_MS = 60_000;
/** The pause after a pass. An archive no pass can keep would otherwise start one at every read. */
const PASS_PAUSE_MS = 5 * 60_000;
/** No pass in the first minutes after a boot, when the daemon's own memory peaks. */
const BOOT_QUIET_MS = 10 * 60_000;
/** The free memory a pass needs: it adds about 210 MiB itself, and live work comes first. */
const FREE_MEMORY_MIB = 2_048;

type WorkerInput = { kind: typeof KIND; stateDir: string; budgetMs: number; except: ReadonlySet<string> };
/** `started` comes before the pass, so startWorker never takes a pass that ended early for a bundle that cannot load. */
type WorkerMessage = { kind: "started" } | { kind: "result"; pass: StepBlocksPass };

/** One thread per pass, which exits when it has reported. A worker that throws or exits with no report rejects. */
export function stepBlocksPassInWorker(stateDir: string, except: ReadonlySet<string>): Promise<StepBlocksPass> {
  return new Promise((resolve, reject) => {
    const input: WorkerInput = { kind: KIND, stateDir, budgetMs: PASS_BUDGET_MS, except };
    const thread = startWorker(import.meta.url, { name: threadName("ledgerStepBlocks"), workerData: input, env: SHARE_ENV,
      // MEASURED on six archives of 43 MiB: a pass adds 213 MiB at its peak, 339 without this; most of it is short-lived lines.
      resourceLimits: { maxYoungGenerationSizeMb: 12 } });
    let crash: Error | undefined;
    thread.on("message", (message: WorkerMessage) => {
      if (message.kind === "result") resolve(message.pass);
    });
    // 'exit' follows 'error', and settling after the report is a no-op.
    thread.on("error", (error) => void (crash = error));
    thread.on("exit", (code) => reject(crash ?? new Error(`the step blocks worker exited with code ${code} before it reported`)));
  });
}

/**
 * What {@link buildMissedStepBlocks} takes: starts a pass unless one runs or ended just now, and writes a row for each. A pass
 * that memory holds back writes a row too, so that copies nobody builds are seen. Create it at the daemon's boot.
 */
export function stepBlocksBuilder(
  clock: Clock,
  append: (row: Record<string, unknown> & { step: string }) => void,
  freeMib: () => number,
  run: typeof stepBlocksPassInWorker = stepBlocksPassInWorker,
): (stateDir: string) => Promise<void> | undefined {
  const failed = new Set<string>();
  let running = false, notBefore = clock.now() + BOOT_QUIET_MS;
  const pass = async (stateDir: string): Promise<void> => {
    const startedAt = clock.now();
    try {
      const { failedAttempts, ...told } = await run(stateDir, failed);
      for (const attempt of failedAttempts) failed.add(attempt);
      append({ step: LEDGER_STEP_BLOCKS_STEP, duration_ms: clock.now() - startedAt, ...told });
    } catch (error) {
      append({ step: LEDGER_STEP_BLOCKS_STEP, duration_ms: clock.now() - startedAt, error: String(error) });
    } finally {
      running = false;
      notBefore = clock.now() + PASS_PAUSE_MS;
    }
  };
  return (stateDir) => {
    if (running || clock.now() < notBefore) return undefined;
    const free = Math.round(freeMib());
    if (free < FREE_MEMORY_MIB) {
      notBefore = clock.now() + PASS_PAUSE_MS;
      append({ step: LEDGER_STEP_BLOCKS_STEP, held: "memory", free_mib: free, needed_mib: FREE_MEMORY_MIB });
      return undefined;
    }
    running = true;
    return pass(stateDir);
  };
}

/** Has the daemon, and no other command, build what its readers miss: every other process reads the copies there are. */
export function installStepBlocksBuilder(command: string | undefined, ...builder: Parameters<typeof stepBlocksBuilder>): void {
  if (command === "daemon") buildMissedStepBlocks(stepBlocksBuilder(...builder));
}

if (!isMainThread && (workerData as { kind?: string } | undefined)?.kind === KIND && parentPort) {
  const { stateDir, budgetMs, except } = workerData as WorkerInput;
  parentPort.postMessage({ kind: "started" } satisfies WorkerMessage);
  parentPort.postMessage({ kind: "result", pass: await runStepBlocksPass(stateDir, { budgetMs, except }) } satisfies WorkerMessage);
}
