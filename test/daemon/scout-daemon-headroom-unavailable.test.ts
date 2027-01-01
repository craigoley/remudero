import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HEADROOM_SAMPLE_MAX_AGE_MS, runDaemon } from "#src/lib/daemon.js";
import { NO_USAGE_PANEL_REASON, readUsagePreferringSdk, sdkProbeSnapshot } from "#src/lib/headroom.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { withTempDir } from "#src/lib/tmp.js";
import { assertWorkerCredentialFile, replaceClaudeFleetCredential, sharedClaudeCredentialDir } from "#src/lib/worker-home.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

async function sampleHeadroom(replaceCredentialAfterTwoReads: boolean) {
  return withTempDir("w1-t20599", async (root) => {
    const store = sharedClaudeCredentialDir(root);
    const credential = join(store, ".credentials.json");
    const ledger = join(root, "ledger.ndjson");
    mkdirSync(store, { recursive: true });
    writeFileSync(credential, JSON.stringify({ claudeAiOauth: {} }));

    let now = Date.now();
    let samples = 0;
    let fallbacks = 0;
    const summary = await runDaemon({ tasks: [], byId: new Map() }, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => true,
      runOne: async (id) => assert.fail(`unexpected dispatch of ${id}`),
      sweepLight: async () => {},
      now: () => new Date(now),
      sleep: async () => { now += HEADROOM_SAMPLE_MAX_AGE_MS + 1; },
      checkStop: () => samples >= 4 ? "headroom samples collected" : undefined,
      log: (step, fields) => appendLedger(ledger, { run_id: "fixture-daemon", task_id: "DAEMON", step, ...fields }),
      readUsage: async (report) => {
        samples++;
        if (replaceCredentialAfterTwoReads && samples === 3) {
          const stagingDir = join(root, "sign-in");
          mkdirSync(stagingDir);
          writeFileSync(join(stagingDir, ".credentials.json"), JSON.stringify({
            claudeAiOauth: { accessToken: "fixture-access", refreshToken: "fixture-refresh" },
          }));
          const result = await replaceClaudeFleetCredential({ realHome: root, stagingDir });
          assert.equal(result.kind, "replaced");
        }
        return readUsagePreferringSdk(
          async (sink) => {
            assertWorkerCredentialFile(credential, (path) => readFileSync(path, "utf8"), "");
            return sdkProbeSnapshot({ rate_limits: { seven_day: { utilization: 34 } } }, sink);
          },
          (sink) => { fallbacks++; sink("parse", NO_USAGE_PANEL_REASON); return undefined; },
          (stage, reason) => report?.(stage, reason),
          () => false,
        );
      },
    }, { headroomEnabled: false });

    assert.equal(summary.stopReason, "stopped");
    assert.equal(samples, 4);
    const rows = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerLine);
    const headroom = rows.filter(({ step }) => step === "daemon.headroom" || step === "daemon.headroom.unavailable");
    return { credential, fallbacks, headroom };
  });
}

test("W1-T20599: daemon.headroom.unavailable no longer recurs", async () => {
  const { fallbacks, headroom } = await sampleHeadroom(true);
  assert.equal(fallbacks, 2);
  assert.deepEqual(headroom.map(({ step }) => step), ["daemon.headroom.unavailable", "daemon.headroom", "daemon.headroom"]);
  assert.deepEqual(headroom.slice(1).map(({ percent_used }) => percent_used), [34, 34]);
});

test("W1-T20599: the symptom is still recorded when its failure occurs", async () => {
  const { credential, fallbacks, headroom } = await sampleHeadroom(false);
  assert.equal(fallbacks, 4);
  assert.deepEqual(headroom.map(({ step }) => step), ["daemon.headroom.unavailable"]);
  assert.equal(headroom[0].enforced, false);
  assert.equal(headroom[0].last_good_age_ms, null);
  assert.equal(headroom[0].reason,
    `sdk: usage control request could not be opened: worker credential: claudeAiOauth holds neither an access credential nor a refresh credential (${credential}) — refusing to spawn a credential-dead worker; parse: ${NO_USAGE_PANEL_REASON}`.slice(0, 400));
});
