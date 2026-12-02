import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { drainEscalationSpool, escalationSpoolDir, HOST_ESCALATION_STEPS, type SpoolEntry } from "#src/lib/host-escalation-spool.js";
import { defaultExecutor, IsolationError, probeIsolation } from "#src/lib/isolation.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { readLedgerLines } from "#src/lib/status.js";
import { collectWorkerResult } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const step = "isolation.probe";
const leadingError = "Reached maximum number of turns (4)";
const configFile = "/worker-home/.claude.json";
const backupFile = "/worker-home/.claude/backups/.claude.json.backup.42";
const notice = `Claude configuration file not found at: ${configFile}\n` +
  `A backup file exists at: ${backupFile}\n` +
  `You can manually restore it by running: cp -f "${backupFile}" "${configFile}"`;

test("W1-T14914 criterion 1: both probe rows lead with the worker error and omit the config notice", async t => {
  const { dir: root } = ownedFixtureDir(t, "isolation-transcript");
  const config = { root } as Config;
  const envelope = { type: "result", subtype: "error_max_turns", is_error: true, errors: [leadingError] };
  const stream = async function* () {
    yield envelope;
    throw new Error(`Claude Code returned an error result: ${envelope.errors.join("; ")}`);
  };
  const collected = await collectWorkerResult(stream(), { childEnvKeys: [], stderrChunks: ["diagnostic after\n"] });
  const errorLines = [collected.stderr.trimEnd(), `${JSON.stringify(envelope)}\ndiagnostic after`];
  for (const errorLine of errorLines) {
    const events = new Map<string, Record<string, unknown>>();
    const exec = defaultExecutor("unused", config, undefined, async () => ({
      ...collected,
      stderr: `${notice}\ndiagnostic before\n{"errors":\n${errorLine}\n`,
    }));
    await assert.rejects(probeIsolation({ settingsFile: "unused", exec,
      log: (name, extra = {}) => { events.set(name, extra); } }), IsolationError);
    for (const name of [step, "isolation_preflight_failed"]) {
      const row = events.get(name);
      assert.ok(row);
      assert.ok(String(row.reason).startsWith(leadingError), String(row.reason));
      const excerpt = String(row.stderr_excerpt);
      assert.ok(excerpt.split("\n")[0].includes(leadingError), excerpt);
      assert.doesNotMatch(excerpt, /configuration file not found|A backup file exists|manually restore/);
      assert.match(excerpt, /diagnostic before[\s\S]*diagnostic after/);
      assert.ok(excerpt.includes('{"errors":'), "a partial envelope stays in transcript order");
    }
  }
});

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "isolation-health");
  const config = { root } as Config;
  const ledger = ledgerPathFor(config);
  const stateDir = dirname(ledger);
  let nextRun = 0;
  const options = () => {
    const run_id = `isolation-${++nextRun}`;
    return { settingsFile: "unused", config,
      log: (name: string, extra: Record<string, unknown> = {}) =>
        appendLedger(ledger, { run_id, task_id: "TEST", step: name, ...extra }) };
  };
  for (let i = 0; i < 12; i++) options().log(step, { isolated: true });
  const reports = () => readLedgerLines(ledger).filter(row => row.task_id === "HARNESS" &&
    (row.step === HOST_ESCALATION_STEPS.spooled || row.step === HOST_ESCALATION_STEPS.withdrawn)).map(row => row.step);
  const pass = () => probeIsolation({ ...options(), exec: async () => ({ transcript: "aliases: 0\nfunctions: 0",
    aliasCount: 0, functionCount: 0 }) });
  const fail = (reason = leadingError) => probeIsolation({ ...options(), exec: async () => ({
    transcript: `[collectWorkerResult] error-result throw swallowed: ${reason}`, aliasCount: NaN, functionCount: NaN, isError: true,
  }) });
  return { stateDir, options, reports, pass, fail };
}

test("W1-T14914 criterion 2: measured streak probability raises one host alert until a fresh pass", async t => {
  const { isolationProbeHealth } = await import("#src/lib/isolation-health.js");
  const now = Date.now();
  const row = (isolated: boolean, offset: number, extra = {}) =>
    ({ step, isolated, ts: new Date(now + offset).toISOString(), ...extra });
  const high = Array.from({ length: 12 }, (_, i) => row(true, -100 + i));
  const tail = [row(false, -3), row(true, -2, { cached: true }), row(false, -1)];
  const health = isolationProbeHealth([...high, ...tail], now);
  assert.equal(health.passRate, 13 / 14);
  assert.equal(health.streakProbability, (1 - 13 / 14) ** 2);
  assert.equal(health.state, "unhealthy");
  const stale = row(false, -8 * 24 * 60 * 60_000);
  const low = Array.from({ length: 12 }, (_, i) => row(false, -100 + i));
  assert.equal(isolationProbeHealth([stale, ...low, row(true, -10), ...tail], now).passRate, 2 / 15);
  assert.equal(isolationProbeHealth([...low, row(true, -10), ...tail], now).state, "healthy");
  assert.equal(isolationProbeHealth(tail, now).state, "unknown");

  const { stateDir, options, reports, pass, fail } = fixture(t);
  const dir = escalationSpoolDir(stateDir);
  const { spooled, withdrawn } = HOST_ESCALATION_STEPS;
  const pending = () => readdirSync(dir).filter(name => name.endsWith(".json"))
    .map(name => JSON.parse(readFileSync(join(dir, name), "utf8")) as SpoolEntry);
  await assert.rejects(fail(), IsolationError);
  assert.deepEqual(reports(), []);
  await assert.rejects(fail(), IsolationError);
  const [entry] = pending();
  assert.ok(entry?.kind === "escalate");
  assert.match(entry.escalation.detail, /2 consecutive isolation probe failures/);
  assert.ok(entry.escalation.detail.includes(leadingError));
  assert.deepEqual(reports(), [spooled], "the just-written failure crosses the bound");
  options().log(step, { isolated: true, cached: true });
  await assert.rejects(fail("different error on the same streak"), IsolationError);
  assert.deepEqual(pending(), [entry]);
  await pass();
  assert.deepEqual(pending(), []);
  assert.deepEqual(reports(), [spooled, withdrawn]);
  for (let i = 0; i < 4; i++) await assert.rejects(fail(), IsolationError);
  assert.equal(pending().length, 1);
  assert.deepEqual(reports(), [spooled, withdrawn, spooled]);

  const url = "https://github.com/fixture/repo/issues/1";
  const closed: string[] = [];
  const poster = {
    clock: systemClock,
    escalate: async () => url,
    close: async (issue: string) => { closed.push(issue); },
    comment: async () => assert.fail("recovery closes the delivered alert"),
  };
  assert.deepEqual(await drainEscalationSpool(stateDir, poster), { delivered: 1, failed: 0 });
  await pass();
  assert.deepEqual(pending().map(entry => entry.kind), ["close"]);
  assert.deepEqual(await drainEscalationSpool(stateDir, poster), { delivered: 1, failed: 0 });
  assert.deepEqual(closed, [url]);
});

test("W1-T14914 criterion 3: a failed alert write leaves probe verdicts and fail-closed evidence intact", async t => {
  const { stateDir, options, pass, fail } = fixture(t);
  writeFileSync(escalationSpoolDir(stateDir), "fixture prevents writing the spool directory");
  const warning = t.mock.method(console, "warn", () => {});
  await assert.rejects(fail(), { name: "IsolationError", observed: "unproven" });
  await assert.rejects(fail(), { name: "IsolationError", observed: "unproven" });
  assert.match(String(warning.mock.calls[0]?.arguments[0]), /isolation probe alert.*EEXIST/);
  assert.equal((await pass()).isolated, true);
  await assert.rejects(probeIsolation({ ...options(), exec: async () => ({
    transcript: "aliases: 0\nfunctions: 1", aliasCount: 0, functionCount: 1,
  }) }), { name: "IsolationError", observed: "0 aliases, 1 functions" });
  assert.equal((await probeIsolation({ ...options(), exec: async () => ({
    transcript: "aliases: 0\nfunctions: 0", aliasCount: 0, functionCount: 0, isError: true,
  }) })).isolated, true);
});
