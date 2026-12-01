import { loadConfig } from "./lib/config.js";
import { startInstallationTokenRefresh } from "./lib/github-app.js";
import { installGhHeldTokenGuard } from "./lib/github-transport.js";
import { appendLedger } from "./lib/ledger.js";
import { ledgerPathFor } from "./lib/ledger-path.js";
import { fixedClock } from "./lib/clock.js";
import { cadenceChildMain, namedMeasurementCadenceChildConfig, WIPE_TEST_CADENCE_CHILD_FLAG, type WipeTestCadenceChildInput } from "./lib/measurement-cadence.js";
import { refreshReviewPublisherToken } from "./lib/review.js";
import { buildWipeTestCadenceDaemonHooks } from "./run-task.js";

export function runWipeTestCadenceChild(opts: {
  statePath: string;
  runId: string;
  input: WipeTestCadenceChildInput;
  attempt: number;
  env?: NodeJS.ProcessEnv;
  tokenRefresh?: Parameters<typeof startInstallationTokenRefresh>[0]["refresh"];
  /** A test's stand-ins for the hooks' seams (the arms, the merged-state read, the policy); the child's own config,
   *  run id, attempt and fire clock always win over them. */
  hooks?: Partial<NonNullable<Parameters<typeof buildWipeTestCadenceDaemonHooks>[0]>>;
}): Promise<number> {
  return cadenceChildMain(opts.statePath, opts.runId, async () => {
    const env = opts.env ?? process.env;
    const config = namedMeasurementCadenceChildConfig(env) ?? loadConfig();
    const token = startInstallationTokenRefresh({
      env,
      refresh: opts.tokenRefresh ?? refreshReviewPublisherToken,
      log: (step, extra) => appendLedger(ledgerPathFor(config), {
        run_id: opts.runId, task_id: "DAEMON", lane: "wipe-test", step, ...extra,
      }),
    });
    let uninstall: (() => void) | undefined;
    try {
      await token.ready;
      if (token.tokenState && token.ensureFresh) {
        uninstall = installGhHeldTokenGuard({ tokenState: token.tokenState, ensureFresh: token.ensureFresh });
      }
      const { decision, firedAt } = opts.input;
      const clock = fixedClock(Date.parse(firedAt));
      return await buildWipeTestCadenceDaemonHooks({
        ...opts.hooks, config, childRunId: opts.runId, recovering: opts.attempt > 1, now: clock.date,
      }).runWipeTestCadence(decision);
    } finally {
      uninstall?.();
      token.stop?.();
    }
  });
}

const [flag, statePath, runId, input, attempt] = process.argv.slice(2);
if (flag === WIPE_TEST_CADENCE_CHILD_FLAG && statePath && runId && input && attempt) {
  void runWipeTestCadenceChild({ statePath, runId, input: JSON.parse(input), attempt: Number(attempt) }).then((code) => process.exit(code));
}
