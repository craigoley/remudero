// src/lib/compiled-source-store.ts — W1-T18484: where main's compiled sources are kept, who fills them, who reads them.
//
// A review proof starts with an empty private /tmp, so it compiled every source it loads, the same files each time.
// The daemon now keeps main's compiled sources at `<config.root>/compiled-sources`, keyed by content and compiler
// settings (scripts/compiled-source-preload.cjs). One process writes there: scripts/fill-compiled-sources.mjs, run from
// an engine tree. A proof gets the folder only inside its sandbox, through a read-only bind; one without a sandbox gets
// none, because the pull request's code would then run with the right to write to it. The fix lane's check of its own round
// (W1-T19335) runs its tests in that same sandbox and reads the folder on the same terms.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defaultChildEntryStoreRoot, runBuildScriptInChild, type RunBuildScript, type StoreBuildResult, type StoreLog } from "./child-entry-store.js";
import { engineTreesRoot } from "./engine-paths.js";
import { acquireInflightLock, InflightLockError } from "./inflight-lock.js";
import { fillLedgerStepFacts } from "./ledger-step-facts.js";

/** The store beside the child-entry store: no worker's sandbox can write in either. */
export const compiledSourceStoreRoot = (configRoot: string): string => join(configRoot, "compiled-sources");

/** This instance's store once a whole pass has filled it, or undefined. The filler writes the preload last. */
export function filledCompiledSourceStore(home: string = homedir()): string | undefined {
  try {
    const store = compiledSourceStoreRoot(dirname(defaultChildEntryStoreRoot(home)));
    return existsSync(join(store, "preload.cjs")) ? store : undefined;
  } catch {
    return undefined; // Reason: an unreadable config names no store, and a proof without one compiles as it always did.
  }
}

/** The fix lane's own off switch: a file of this name beside the store. Review proofs do not read it. */
export const FIX_LANE_STORE_OFF_NAME = "compiled-sources-fix-lane.off";

/** W1-T19335: the store as a fix round's tests get it, or undefined when it is not filled or the fix lane's switch is off. */
export function fixLaneCompiledSourceStore(home?: string): string | undefined {
  const store = filledCompiledSourceStore(home);
  return store === undefined || existsSync(join(dirname(store), FIX_LANE_STORE_OFF_NAME)) ? undefined : store;
}

/** `args` with the store's preload ahead of tsx, or `args` itself when they start no tsx. */
export function withCompiledSources(args: readonly string[], store: string): readonly string[] {
  const at = args.findIndex((arg, index) => arg === "--import" && args[index + 1] === "tsx");
  return at < 0 ? args : [...args.slice(0, at), "--import", join(store, "preload.cjs"), ...args.slice(at)];
}

/** Fill `store` from the engine tree at `engineRoot`, in a child process. Never rejects: a failure is ledgered. */
export async function fillCompiledSourceStore(
  engineRoot: string, store: string, log: StoreLog, run: RunBuildScript = runBuildScriptInChild,
): Promise<void> {
  const script = join(engineRoot, "scripts", "fill-compiled-sources.mjs");
  if (!existsSync(script)) return;
  try {
    log("compiled_sources.filled", { engine: engineRoot, ...(JSON.parse(await run(script, ["--out", store], engineRoot)) as Record<string, number>) });
  } catch (error) {
    log("compiled_sources.fill_failed", { engine: engineRoot, reason: String((error as Error)?.message ?? error).slice(0, 400) });
  }
}

/**
 * The step after an engine build: fill the instance's store from the engine that build names, if it names one. Never from
 * the run's worktree, which its worker rewrites while the fill runs.
 */
export async function fillFromStoredEngine(configRoot: string, stored: StoreBuildResult, log: StoreLog, run?: RunBuildScript): Promise<void> {
  if (stored.kind !== "built" && stored.kind !== "present") return;
  const engines = engineTreesRoot(join(configRoot, "state"));
  const engine = join(engines, stored.hash);
  // Share the pin used by engine advance and pruning. A pass that finds it busy leaves the fill to a later pass.
  let pin;
  try {
    pin = acquireInflightLock(engines, `${stored.hash}.pin`, { run_id: `compiled-sources-${process.pid}` });
  } catch (error) {
    if (!(error instanceof InflightLockError)) {
      log("compiled_sources.fill_failed", { engine, reason: String((error as Error)?.message ?? error).slice(0, 400) });
    }
    return;
  }
  try {
    await fillCompiledSourceStore(engine, compiledSourceStoreRoot(configRoot), log, run);
    await fillLedgerStepFacts(engine, log, run ?? runBuildScriptInChild);
  } finally {
    pin.release();
  }
}
