// src/lib/ledger-step-facts.ts — W1-T19878: where the write-only ledger step count's facts are kept, who writes them, who reads them.
//
// The count parsed every source file of src/ each time it ran, some 13 CPU seconds, though a branch changes few of them.
// The daemon now keeps what each of main's files says in the engine tree it cut from main, and the harness's own two runs
// of the count (a repair round's check and the gate before a pull request) parse only the files that differ. No verdict is
// kept: every step is still decided from all the files. A worker's own run of the count and CI's never get the file.
//
// An engine tree is outside every folder a worker may write, and the gate's sandbox holds the harness's tree read-only.
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultChildEntryStoreRoot, type RunBuildScript, type StoreLog } from "./child-entry-store.js";
import { ENGINES_DIR, ENGINE_SOURCE_HASH, engineTreesRoot } from "./engine-paths.js";

/** scripts/census-precheck.mjs reads the file this names. */
export const LEDGER_STEP_FACTS_ENV = "RMD_LEDGER_STEP_FACTS";
const HARNESS_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** In an engine tree's dist/, which git ignores. */
export const ledgerStepFactsPath = (engineRoot: string): string => join(engineRoot, "dist", "ledger-step-facts");

/** The facts of the engine tree this harness runs from, or undefined: any other checkout has none, whatever its dist/ holds. */
export function ownLedgerStepFacts(harnessRoot: string = HARNESS_ROOT): string | undefined {
  const root = harnessRoot.replace(/\/$/, "");
  if (!ENGINE_SOURCE_HASH.test(basename(root)) || basename(dirname(root)) !== ENGINES_DIR) return undefined;
  return existsSync(ledgerStepFactsPath(root)) ? ledgerStepFactsPath(root) : undefined;
}

/** The facts written last under `<state>/engines`, or undefined. Each file in them is keyed by its text, so any engine's will do. */
export function newestLedgerStepFacts(engines: string): string | undefined {
  if (!existsSync(engines)) return undefined;
  return readdirSync(engines).filter((name) => ENGINE_SOURCE_HASH.test(name))
    .flatMap((name) => {
      const path = ledgerStepFactsPath(join(engines, name));
      const at = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      return at === undefined ? [] : [{ path, at }];
    })
    .sort((a, b) => b.at - a.at)[0]?.path;
}

/**
 * For the daemon's own check of a repair round, which can run from the managed checkout: its engine's facts, else this
 * instance's newest. Never for the gate, whose HOME a branch's tests can write to.
 */
export function repairLedgerStepFacts(harnessRoot?: string, home?: string): string | undefined {
  try {
    return ownLedgerStepFacts(harnessRoot) ?? newestLedgerStepFacts(engineTreesRoot(join(dirname(defaultChildEntryStoreRoot(home)), "state")));
  } catch {
    return undefined; // Reason: an unreadable config or engine folder names no file, and the count then parses every file.
  }
}

/** Write the engine tree's facts once, taking unchanged files from the newest other engine's. Never rejects: a failure is ledgered. */
export async function fillLedgerStepFacts(engineRoot: string, log: StoreLog, run: RunBuildScript): Promise<void> {
  const script = join(engineRoot, "scripts", "write-only-ledger-step-ratchet.mjs");
  const file = ledgerStepFactsPath(engineRoot);
  if (!existsSync(script) || existsSync(file)) return;
  try {
    const from = newestLedgerStepFacts(dirname(engineRoot));
    const args = ["--root", engineRoot, "--write-facts", file, ...(from === undefined ? [] : ["--facts", from])];
    log("ledger_step_facts.filled", { engine: engineRoot, ...(JSON.parse(await run(script, args, engineRoot)) as Record<string, number>) });
  } catch (error) {
    log("ledger_step_facts.fill_failed", { engine: engineRoot, reason: String((error as Error)?.message ?? error).slice(0, 400) });
  }
}
