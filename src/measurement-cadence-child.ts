// W1-T5723: the measurement cadence's child-process entry, spawned by `childMeasurementCadenceSpawn`. W1-T11179: it
// mints and renews its own App token, as the daemon does, instead of reading the GH_TOKEN it was spawned with.
// W1-T6495: it measures the config the daemon named, never one from $HOME, resolved inside the run (a bad one fails).
import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname } from "node:path";
import type { Clock } from "./lib/clock.js";
import { startInstallationTokenRefresh } from "./lib/github-app.js";
import { fixLineageReplayCommand } from "./lib/fix-lineage-replay.js";
import { installGhHeldTokenGuard } from "./lib/github-transport.js";
import { appendLedger, type LedgerLine } from "./lib/ledger.js";
import { ledgerPathFor } from "./lib/ledger-path.js";
import { MEASUREMENT_CADENCE_CHILD_FLAG, measurementCadenceChildAttempt, measurementCadenceChildMain, measurementCadenceChildRun, namedMeasurementCadenceChildConfig, recordFixLineageReplay, type FixLineageCadencePorts } from "./lib/measurement-cadence.js";
import { loadConfig, type Config } from "./lib/config.js";
import { refreshReviewPublisherToken } from "./lib/review.js";
import { sampleChildCpu } from "./lib/run-child-cpu.js";
import { buildMeasurementCadenceDaemonHooks, fixLineageProductionInput } from "./run-task.js";

const ledgerNamedIn = (env: NodeJS.ProcessEnv) => (row: LedgerLine): void =>
  appendLedger(ledgerPathFor(namedMeasurementCadenceChildConfig(env) ?? loadConfig()), row);

/** The measurement itself, in the ledger the daemon named: some runs say there what they spent their CPU on. */
export function sampledMeasurement(runId: string, work: () => Promise<number>, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return sampleChildCpu({ run_id: runId, task_id: "DAEMON", kind: "measurement" }, work, ledgerNamedIn(env));
}

export async function withMeasurementCadenceChildToken(opts: {
  runId: string;
  run: () => Promise<number>;
  env?: NodeJS.ProcessEnv;
  ledger?: (row: LedgerLine) => void;
  startRefresh?: typeof startInstallationTokenRefresh;
  refresh?: Parameters<typeof startInstallationTokenRefresh>[0]["refresh"];
  setTimer?: Parameters<typeof startInstallationTokenRefresh>[0]["setTimer"];
  clearTimer?: Parameters<typeof startInstallationTokenRefresh>[0]["clearTimer"];
  clock?: Clock;
}): Promise<number> {
  const env = opts.env ?? process.env;
  const ledger = opts.ledger ?? ledgerNamedIn(env);
  const token = (opts.startRefresh ?? startInstallationTokenRefresh)({
    env,
    refresh: opts.refresh ?? refreshReviewPublisherToken,
    setTimer: opts.setTimer,
    clearTimer: opts.clearTimer,
    now: opts.clock ? () => opts.clock!.now() : undefined,
    log: (step, extra) => ledger({ run_id: opts.runId, task_id: "DAEMON", lane: "measurement-cadence", step, ...extra } as LedgerLine),
  });
  if (token.ready) await token.ready;
  // W1-T14543: this child's gh calls never present the held token past its expiry; the daemon installs no guard.
  const { tokenState, ensureFresh } = token;
  const uninstall = tokenState && ensureFresh ? installGhHeldTokenGuard({ tokenState, ensureFresh }) : undefined;
  try {
    return await opts.run();
  } finally {
    uninstall?.();
    token.stop?.();
  }
}

/** The cadence's ledger and the replay verb itself. The verb's ports read $HOME's config, so a fire measuring another
 *  root refuses before it spends (W1-T6495). That config is read inside `replay`, whose failure is named on the result. */
export function fixLineageCadencePorts(named: Config | undefined): FixLineageCadencePorts {
  const config = named ?? loadConfig();
  return {
    stateDir: dirname(ledgerPathFor(config)),
    replay: async (argv, onStopped) => {
      const own = loadConfig();
      if (config.root !== own.root) throw new Error(`the replay reads ${own.root}, not the cadence's root ${config.root}`);
      return await fixLineageReplayCommand(argv, { ...fixLineageProductionInput(), onStopped });
    },
  };
}

const FIX_LINEAGE_REPLAY_CHILD_FLAG = "--fix-lineage-replay-child";

export async function launchFixLineageReplay(
  runId: string,
  spawnChild: typeof spawn = spawn,
  writeError: (message: string) => void = message => process.stderr.write(message),
): Promise<void> {
  try {
    const replay = spawnChild(process.execPath, [...process.execArgv, process.argv[1]!, FIX_LINEAGE_REPLAY_CHILD_FLAG, runId], {
      detached: true,
      stdio: ["ignore", "ignore", "inherit"],
    });
    await once(replay, "spawn");
    replay.unref();
  } catch (e) {
    const reason = String(e);
    writeError(`fix-lineage replay did not start: ${reason}\n`);
  }
}

const [flag, ...args] = process.argv.slice(2);
const [statePath, measurementRunId] = args;
if (flag === MEASUREMENT_CADENCE_CHILD_FLAG && statePath && measurementRunId) {
  const runId = measurementRunId;
  const run = measurementCadenceChildRun(
    process.env,
    (config, { recordFire }) => buildMeasurementCadenceDaemonHooks({ ...(config ? { config } : {}), recordFire }),
    measurementCadenceChildAttempt(statePath, runId),
  );
  void withMeasurementCadenceChildToken({
    runId, run: () => sampledMeasurement(runId, () => measurementCadenceChildMain(statePath, runId, run)),
  }).then(async (code) => {
    if (code === 0) await launchFixLineageReplay(runId);
    process.exit(code);
  });
} else if (flag === FIX_LINEAGE_REPLAY_CHILD_FLAG && args[0]) {
  const runId = args[0];
  void withMeasurementCadenceChildToken({
    runId, run: () => recordFixLineageReplay(runId, () => fixLineageCadencePorts(namedMeasurementCadenceChildConfig(process.env))),
  }).then((code) => process.exit(code));
}
