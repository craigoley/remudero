/**
 * The container entry for the serve supervisor (arch-phase3-design.md §5 step 4, P3-07):
 *
 *   node --import /app/node_modules/tsx/dist/loader.mjs /app/src/lib/serve-supervisor-main.ts \
 *     -- serve --host 0.0.0.0 --port 4317
 *
 * It runs from the BAKED image (/app), so it changes only with an image rebuild and a replace. The
 * generations it forks run from the serve clone (the cold start) and the two slots under
 * `RMD_SERVE_GENS_DIR`, each with its own checkout and `node_modules`.
 *
 * W1-T9117 (ADR 0008, "Serve"): when the image's own `serve-supervisor-main` bundle is current, deploy/serve-container.sh
 * starts it from that bundle instead, `node --enable-source-maps /app/dist/child-entries/serve-supervisor-main.mjs`, and
 * names the choice in RMD_MAIN_ENTRY. `serve.supervisor_start` carries it, and a bundled supervisor settles its boot
 * attempt there: one that never got so far sends the next start of the image to tsx.
 */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { appendLedger } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { readServeCpuLevel } from "./serve-cpu-level.js";
import { buildSlotChildEntries, createSlotPreparer, prepareSlotDeps, runCommand, type RunCommand } from "./serve-slots.js";
import { startGithubHookListener } from "./github-hook-listener.js";
import {
  createServeSupervisor, handoffSwitch, serveHostOf, settleMainAttemptIn, SERVE_HANDOFF_SPACING_BASE_MS, type ServeSupervisor, type ServeSupervisorOptions,
} from "./serve-supervisor.js";

export const SERVE_GENS_DIR_ENV = "RMD_SERVE_GENS_DIR";
/** W1-T9117: what deploy/serve-container.sh tells the supervisor of its own entry, `<kind>:<reason>` (as bin/rmd tells the daemon). */
export const SUPERVISOR_ENTRY_ENV = "RMD_MAIN_ENTRY";

export interface SupervisorMainOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  run?: RunCommand;
  headSha?: (repoDir: string) => string;
  log?: ServeSupervisorOptions["log"];
  create?: (opts: ServeSupervisorOptions) => ServeSupervisor;
  /** W1-T14986: starts the webhook listener thread; defaults to {@link startGithubHookListener}, nothing when its port is unset. */
  hookListener?: typeof startGithubHookListener;
  onSignal?: (signal: NodeJS.Signals, handler: () => void) => void;
  /** W1-T9117: whether this process runs from its bundle; defaults to the mark every bundle's banner sets. */
  bundled?: () => boolean;
  /** W1-T9117: settles the supervisor's own boot attempt in its tree; defaults to {@link settleMainAttemptIn}. */
  settleOwnEntry?: (root: string) => boolean;
  /** W1-T9117: the tree this supervisor runs from, where its bundle's attempt sits; defaults to this file's own tree. */
  ownRoot?: string;
}

/** W1-T9117: the fields `serve.supervisor_start` names the supervisor's own entry with. */
export interface SupervisorEntryFields {
  entry_kind: "bundle" | "tsx";
  entry_reason: string;
  entry_settled?: boolean;
  entry_settle_error?: string;
}

/**
 * W1-T9117: which entry this supervisor started from and why, read once from {@link SUPERVISOR_ENTRY_ENV} and removed so
 * no generation inherits a choice not made for it. A bundled supervisor that has come this far settles its attempt.
 */
export function supervisorEntry(env: NodeJS.ProcessEnv, opts: Pick<SupervisorMainOptions, "bundled" | "settleOwnEntry" | "ownRoot"> = {}): SupervisorEntryFields {
  const named = env[SUPERVISOR_ENTRY_ENV];
  delete env[SUPERVISOR_ENTRY_ENV];
  const bundled = (opts.bundled ?? (() => (globalThis as { __rmd_bundled?: boolean }).__rmd_bundled === true))();
  const at = named?.indexOf(":") ?? -1;
  const kind = bundled ? "bundle" : "tsx";
  // The launcher's reason counts only when it names the entry this process really runs from.
  const reason = named !== undefined && at > 0 && named.slice(0, at) === kind ? (named.slice(at + 1) || "unnamed") : "launcher-unnamed";
  if (!bundled) return { entry_kind: kind, entry_reason: reason };
  const root = opts.ownRoot ?? fileURLToPath(new URL("../..", import.meta.url));
  try {
    return { entry_kind: kind, entry_reason: reason, entry_settled: (opts.settleOwnEntry ?? settleMainAttemptIn)(root) };
  } catch (err) {
    // Unsettled costs only the next start of this image its bundle (it starts on tsx): name why, and carry on.
    return { entry_kind: kind, entry_reason: reason, entry_settled: false, entry_settle_error: String((err as Error)?.message ?? err).slice(0, 200) };
  }
}

/** The arguments after `--` are serve's own: `serve --host 0.0.0.0 --port 4317`. */
export function serveArgsOf(argv: readonly string[]): string[] {
  const at = argv.indexOf("--");
  const args = at === -1 ? [...argv] : argv.slice(at + 1);
  return args.length > 0 ? args : ["serve"];
}

export async function runServeSupervisor(argv: readonly string[], opts: SupervisorMainOptions = {}): Promise<ServeSupervisor> {
  const env = opts.env ?? process.env;
  const repoDir = opts.cwd ?? process.cwd();
  const gensDir = env[SERVE_GENS_DIR_ENV] ?? join(homedir(), "rmd-serve-gens");
  const run = opts.run ?? runCommand;
  const runId = `SERVE-SUPERVISOR-${process.pid}`;
  const log = opts.log ?? ((step: string, extra: Record<string, unknown> = {}) => appendLedger(ledgerPathFor(loadConfig()), { run_id: runId, task_id: "SERVE", step, lane: "serve", ...extra }));
  // The cold generation runs from the clone the entrypoint synced; its install is made fresh here,
  // because a supervised generation skips serve's own fetch-and-install gate.
  const coldDeps = await prepareSlotDeps(repoDir, repoDir, run);
  // W1-T9421: and its worker bundles are built, as a prepared slot's are.
  const coldChildEntries = await buildSlotChildEntries(repoDir, run);
  const serveArgs = serveArgsOf(argv);
  // W1-T14986: ships dark; RMD_SERVE_HOOK_PORT unset starts no thread.
  const hookListener = (opts.hookListener ?? startGithubHookListener)({ env, host: serveHostOf(serveArgs), log });
  const sha = (opts.headSha ?? ((dir: string) => execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()))(repoDir);
  const supervisor = (opts.create ?? createServeSupervisor)({
    coldSlot: { dir: repoDir, sha, deps: coldDeps },
    prepare: createSlotPreparer({ repoDir, gensDir, run, log }),
    serveArgs,
    handoffEnabled: handoffSwitch(env, gensDir),
    spacingBaseMs: SERVE_HANDOFF_SPACING_BASE_MS,
    spaceFromBoot: true,
    // W1-T13277: between generations, serve's port answers 503 with the restarting state, not a refused connection.
    restartingAnswer: true,
    ...(hookListener ? { hookListener } : {}),
    cpuBudget: { level: (now) => readServeCpuLevel(dirname(ledgerPathFor(loadConfig())), now) },
    log,
  });
  const onSignal = opts.onSignal ?? ((signal, handler) => void process.once(signal, handler));
  for (const signal of ["SIGTERM", "SIGINT"] as const) onSignal(signal, () => void supervisor.shutdown(signal.toLowerCase()));
  log("serve.supervisor_start", { sha, repoDir, gensDir, coldDeps, coldChildEntries, ...supervisorEntry(env, opts) });
  await supervisor.start();
  return supervisor;
}

// diff-cov: process-boundary - the container's direct entry; tests drive runServeSupervisor itself.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runServeSupervisor(process.argv.slice(2)).catch((err: unknown) => {
    console.error(`rmd serve-supervisor: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  });
}
