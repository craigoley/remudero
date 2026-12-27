/**
 * THE LONG FAST-GATE CHECKS, STARTED BEFORE THE TYPE CHECK (`rmd preflight --ahead`).
 *
 * The gate runs one check after another and blocks on each. MEASURED 2026-12-27 on a hosted runner with four cores: the
 * type check took 70 s and the fast checks 89 s after it, while the type check kept about one and a half cores busy.
 *
 * NOTHING ELSE CHANGES. The commands are the ones {@link runPreflightFast} asks for, recorded from the gate itself, so no
 * second list can differ from it. Each check still runs once, is judged in its own place and by its own code, and only finds
 * its command already ended, or waits for the rest of it. A result that is missing for any reason is measured then, as
 * without this.
 *
 * LEFT WHERE THEY ARE: the checks with a cost bound. That bound compares their times, which work beside them would change.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FAST_GATE_STEPS, runPreflightFast, type FastGateStep, type PreflightStepLog } from "./ci-parity.js";
import { defaultPreflightSpawn, type PreflightSpawn } from "./commit-message.js";
import { defaultProbe } from "./host-memory-ledger.js";
import { SELF_SYNC_GUARD_ENV } from "./self-sync.js";
import { sleepSync } from "./test-slot.js";
import { RMD_TMP_PREFIX } from "./tmp.js";

const RUNNER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "run-ahead.mjs");
/** How often a check looks whether its command, still running, has ended. bound kind: poll interval. */
const LOOK_AGAIN_MS = 50;

type SpawnOptions = Parameters<PreflightSpawn>[2];

/** One command the gate will ask for, and how its environment differs from this process's own. */
export interface AheadCommand {
  file: string;
  args: string[];
  cwd: string | undefined;
  set: Record<string, string>;
  drop: string[];
}

export interface AheadChecks {
  /** The gate's own spawn: a command started ahead answers with its kept result, once; every other runs now. */
  spawn: PreflightSpawn;
  /** Ends whatever still runs, removes the results, and says which checks were answered by them. */
  stop: () => Array<{ command: string; ms: number }>;
}

export interface AheadOptions {
  light?: boolean;
  stepLog?: PreflightStepLog;
  /** What runs a command that was not started ahead. */
  spawn?: PreflightSpawn;
  steps?: readonly FastGateStep[];
  packageJsonText?: string;
  width?: number;
  runner?: string;
}

const commandOf = (file: string, args: string[], opts: SpawnOptions, own: NodeJS.ProcessEnv): AheadCommand => ({
  file, args, cwd: opts?.cwd,
  set: Object.fromEntries(Object.entries(opts?.env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  // The gate takes some names out of its own environment around a check.
  drop: Object.keys(own).filter((name) => !(name in process.env)).sort(),
});

/** The commands of the fast checks that have no cost bound, in the gate's order: the gate itself runs, with a spawn that only notes. */
export function aheadCommands(repoRoot: string, opts: AheadOptions = {}): AheadCommand[] {
  const own = { ...process.env }, commands: AheadCommand[] = [];
  const silent = opts.stepLog && { ...opts.stepLog, plan: () => {}, phase: () => {}, job: () => {}, running: () => {}, slotLine: () => {} };
  runPreflightFast(repoRoot, {
    steps: (opts.steps ?? FAST_GATE_STEPS).filter(({ boundMs }) => boundMs === undefined),
    commandsOnly: true, ...(opts.light ? { light: true } : {}), ...(silent ? { stepLog: silent } : {}),
    ...(opts.packageJsonText === undefined ? {} : { packageJsonText: opts.packageJsonText }),
    spawn: (file, args, given) => {
      commands.push(commandOf(file, args, given, own));
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  return commands;
}

/** Starts {@link aheadCommands} in a process beside this one, which ends with it. */
export function startAheadChecks(repoRoot: string, opts: AheadOptions = {}): AheadChecks {
  const now = opts.spawn ?? defaultPreflightSpawn, own = { ...process.env };
  const commands = aheadCommands(repoRoot, opts), keys = commands.map((command) => JSON.stringify(command));
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}preflight-ahead-`));
  // One core stays with the type check.
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ width: opts.width ?? Math.max(1, availableParallelism() - 1), commands }));
  const runner = spawn(process.execPath, [opts.runner ?? RUNNER, dir], { stdio: ["pipe", "ignore", "inherit"],
    env: { ...process.env, [SELF_SYNC_GUARD_ENV]: undefined } });
  runner.on("error", (error) => console.error(`preflight --ahead: every check runs in its own place: ${error.message}`));
  runner.unref();
  const answered: Array<{ command: string; ms: number }> = [];
  const taken = new Set<number>();
  // This process blocks from here on and never reaps the runner, so a runner that died stays listed as a zombie. Without
  // a /proc (macOS) the probe calls a zombie alive, and only `ps` tells them apart.
  const alive = (): boolean => runner.pid !== undefined && defaultProbe(runner.pid).state !== "gone" && (existsSync("/proc/self/stat") ||
    !defaultPreflightSpawn("ps", ["-o", "stat=", "-p", String(runner.pid)], {}).stdout.trim().startsWith("Z"));
  const kept = (index: number): ReturnType<PreflightSpawn> | undefined => {
    const path = join(dir, `${index}.json`);
    while (!existsSync(path)) {
      if (!alive()) return undefined;
      sleepSync(LOOK_AGAIN_MS);
    }
    try {
      const { status, signal, error, ms } = JSON.parse(readFileSync(path, "utf8")) as { status: number | null; signal: string | null; error?: string; ms: number };
      const result = { status, stdout: readFileSync(join(dir, `${index}.out`), "utf8"), stderr: readFileSync(join(dir, `${index}.err`), "utf8"),
        ...(error === undefined ? {} : { error }), signal: signal ?? undefined };
      const { file, args } = commands[index]!;
      answered.push({ command: [file === process.execPath ? "node" : file, ...args].join(" "), ms });
      return result;
    } catch (error) {
      console.error(`preflight --ahead: a kept result could not be read, so its check runs now: ${String(error)}`);
      return undefined;
    }
  };
  return {
    spawn: (file, args, given) => {
      const key = given?.input !== undefined || given?.stream ? undefined : JSON.stringify(commandOf(file, args, given, own));
      const index = key === undefined ? -1 : keys.findIndex((one, i) => one === key && !taken.has(i));
      if (index < 0) return now(file, args, given);
      taken.add(index);
      return kept(index) ?? now(file, args, given);
    },
    stop: () => {
      runner.kill("SIGTERM");
      runner.stdin?.destroy();
      rmSync(dir, { recursive: true, force: true });
      return answered;
    },
  };
}
