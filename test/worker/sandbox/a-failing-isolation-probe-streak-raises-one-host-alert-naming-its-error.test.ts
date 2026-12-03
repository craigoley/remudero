import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { ESCALATION_SPOOL_DIRNAME } from "#src/lib/host-escalation-spool.js";
import { isolationProbeHealth } from "#src/lib/isolation-health.js";
import { defaultExecutor, IsolationError, probeIsolation, type ProbeExecResult } from "#src/lib/isolation.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { collectWorkerResult } from "#src/lib/worker.js";
import { runTask } from "#src/run-task.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PROBE = "isolation.probe";
const ALERT = "isolation.probe.alert";
const CAUSE = "Claude Code returned an error result: Reached max turns (6)";
const ERROR_LINE = `[collectWorkerResult] error-result throw swallowed: ${CAUSE}`;
const NOTICE = [
  "Claude configuration file not found at: /tmp/worker-home/.claude.json",
  "A backup file exists at: /tmp/worker-home/.claude/backups/.claude.json.backup.123",
  'You can manually restore it by running: cp -f "/tmp/worker-home/.claude/backups/.claude.json.backup.123" "/tmp/worker-home/.claude.json"',
].join("\n");
const failure: ProbeExecResult = {
  aliasCount: NaN, functionCount: NaN, isError: true, transcript: `${NOTICE}\n${ERROR_LINE}`,
};
const pass: ProbeExecResult = {
  aliasCount: 0, functionCount: 0, transcript: "aliases: 0\nfunctions: 0",
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-isolation-health-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config: Config = { root, claudeBin: "/bin/true", installRoot: REPO_ROOT };
  const path = ledgerPathFor(config);
  const stateDir = dirname(path);
  const spool = join(stateDir, ESCALATION_SPOOL_DIRNAME);
  let nextRunId = 0;
  const log = (step: string, fields?: Record<string, unknown>) => {
    appendLedger(path, { step, task_id: "TST-ISOLATION", run_id: `probe-${++nextRunId}`, ...fields });
  };
  const probe = (exec: () => Promise<ProbeExecResult>) =>
    probeIsolation({ settingsFile: "unused", config, log, exec });
  // ledger-read-intent: live — each fixture uses an unrotated ledger.
  const rows = () => readLedgerLines(path);
  return { config, stateDir, spool, log, probe, rows };
}

function seedPassingHistory(log: ReturnType<typeof fixture>["log"]) {
  const now = Date.now();
  const day = 86_400_000;
  log(PROBE, { ts: new Date(now - 8 * day).toISOString(), isolated: false });
  log(PROBE, { ts: new Date(now - 60_000).toISOString(), isolated: false });
  for (let i = 9; i > 0; i--) {
    log(PROBE, { ts: new Date(now - i * 1000).toISOString(), isolated: true });
  }
}

test("W1-T14914 criterion 1: both failure rows lead with the worker error and omit the config notice", async t => {
  const { config, probe, rows } = fixture(t);
  async function* sdkMessages() {
    yield { type: "result", subtype: "error_max_turns", is_error: true, errors: ["Reached max turns (6)"],
      session_id: "probe", total_cost_usd: 0.01 };
    throw new Error(CAUSE);
  }
  const worker = await collectWorkerResult(sdkMessages(), { childEnvKeys: [] });
  const captured = `before notice\n${NOTICE}\nafter notice\n${worker.stderr.trim()}\nafter result`;
  const defaultExec = defaultExecutor("unused", config, undefined, async () => ({ ...worker, stderr: captured }));
  await assert.rejects(probe(defaultExec), IsolationError);

  const envelopeError = "Worker authentication failed";
  const envelope = JSON.stringify({ type: "result", is_error: true, errors: ["", envelopeError] });
  const rawResult = `before notice\n${NOTICE}\nafter notice\n${envelope}\nafter result`;
  await assert.rejects(probe(async () => ({ ...failure, transcript: rawResult })), IsolationError);

  const reported = rows().filter(row => row.step === PROBE || row.step === "isolation_preflight_failed");
  assert.equal(reported.length, 4);
  for (const [index, row] of reported.entries()) {
    const leadingError = index < 2 ? ERROR_LINE : envelopeError;
    assert.equal(row.step, index % 2 === 0 ? PROBE : "isolation_preflight_failed");
    assert.ok(String(row.reason).startsWith(leadingError), `unexpected reason: ${row.reason}`);
    assert.equal(String(row.stderr_excerpt).replace(/\n+/g, "\n"),
      [leadingError, "before notice", "after notice", "after result"].join("\n"));
  }
});

test("W1-T14914 criterion 2: the measured streak raises one host alert, clears on a pass and can raise again", async t => {
  const { spool, log, probe, rows } = fixture(t);
  seedPassingHistory(log);
  const health = () => isolationProbeHealth(rows().filter(row => row.step === PROBE), Date.now());
  const alertRows = () => rows().filter(row => row.step === ALERT);
  const fail = () => assert.rejects(probe(async () => failure), IsolationError);
  await fail();
  log(PROBE, { provider: "cash", reason: "structural check has no boolean verdict" });
  log(PROBE, { isolated: true, cached: true });
  await fail();
  const rate = 10 / 12;
  assert.equal(health().passRate, rate);
  assert.equal(health().failureStreak, 2);
  assert.equal(health().streakProbability, (1 - rate) ** 2);
  assert.equal(health().state, "healthy");
  assert.deepEqual(alertRows(), []);

  await fail();
  assert.equal(health().streakProbability, (1 - rate) ** 3);
  assert.equal(health().state, "unhealthy");
  const [entry, ...otherEntries] = readdirSync(spool);
  assert.ok(entry);
  assert.deepEqual(otherEntries, []);
  const alert = JSON.parse(readFileSync(join(spool, entry), "utf8"));
  assert.equal(alert.source, PROBE);
  assert.match(alert.escalation.detail, /3 consecutive isolation probes failed.*Reached max turns \(6\)/);
  await fail();
  assert.deepEqual(alertRows().map(row => row.action), ["raised"]);
  assert.equal(JSON.parse(readFileSync(join(spool, entry), "utf8")).count, 1);

  assert.equal((await probe(async () => pass)).isolated, true);
  assert.equal(health().failureStreak, 0);
  assert.deepEqual(alertRows().map(row => row.action), ["raised", "cleared"]);
  assert.deepEqual(readdirSync(spool), []);

  for (let i = 0; i < 4; i++) await fail();
  assert.equal(health().state, "healthy");
  assert.deepEqual(alertRows().map(row => row.action), ["raised", "cleared"]);
  await fail();
  assert.deepEqual(alertRows().map(row => row.action), ["raised", "cleared", "raised"]);
});

test("W1-T14914 criterion 3: alert transport failure preserves a pass and the run's fail-closed verdict", async t => {
  const { config, stateDir, spool, log, probe, rows } = fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  mkdirSync(stateDir, { recursive: true });
  const lockDir = join(stateDir, "isolation-probe-health");
  writeFileSync(lockDir, "a file cannot be an alert lock directory");
  assert.equal((await probe(async () => ({ ...pass, isError: true }))).isolated, true);
  rmSync(lockDir);

  seedPassingHistory(log);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(probe(async () => failure), { name: "IsolationError", observed: "unproven" });
  }
  writeFileSync(spool, "a file cannot be an escalation spool directory");
  const planPath = join(config.root, "tasks.yaml");
  writeFileSync(planPath, [
    "- id: TST-ISOLATION",
    "  title: isolation preflight",
    "  repo: remudero",
    "  type: implement",
    "  verify: auto",
    "  risk: medium",
    "  files: [src/lib/isolation.ts]",
    "  origin: architect",
    "  status: queued",
  ].join("\n"));
  const result = await runTask("TST-ISOLATION", {
    config, planPath, skipGitSync: true,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    spawn: async () => assert.fail("the failure must block task work"),
    containmentExec: async token => ({
      transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false,
      insideWriteCreated: true, costUsd: 0,
    }),
    isolationExec: async () => failure,
  });
  assert.equal(result.verdict, "blocked_isolation");
  const ledger = rows();
  const verdict = ledger.find(row => row.step === "verdict" && row.verdict === "blocked_isolation");
  assert.equal(verdict?.observed, "unproven");
  assert.equal(ledger.findLast(row => row.step === PROBE)?.isolated, false);
  assert.equal(ledger.some(row => row.step === ALERT && row.action === "raised"), false);
  const alertErrors = errors.mock.calls.filter(call => /could not update isolation probe alert/.test(String(call.arguments[0])));
  assert.equal(alertErrors.length, 2);
});
