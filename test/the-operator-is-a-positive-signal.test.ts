import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger, deriveLedgerActor, ledgerRowActor } from "#src/lib/ledger.js";
import { configPath, loadConfig } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { main, serveCommand } from "#src/run-task.js";

test("W1-T4068: scratch HOME preserves the browser cache for this process and its children", () => {
  const home = mkdtempSync(join(tmpdir(), "rmd-browser-home-"));
  const env = {
    ...process.env, HOME: home, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined,
    XDG_CACHE_HOME: undefined, LOCALAPPDATA: undefined, PLAYWRIGHT_BROWSERS_PATH: undefined,
  };
  const probe = (setup: boolean, browserPath?: string) => JSON.parse(execFileSync(process.execPath, [
    "--import", "tsx",
    ...(setup ? ["--import", "./test/setup/tmp-hygiene.ts"] : []),
    "--input-type=module", "--eval",
    'import { chromium } from "playwright"; console.log(JSON.stringify({ home: process.env.HOME, executable: chromium.executablePath(), browserPath: process.env.PLAYWRIGHT_BROWSERS_PATH }));',
  ], { encoding: "utf8", env: { ...env, PLAYWRIGHT_BROWSERS_PATH: browserPath } }));
  const control = probe(false);
  const isolated = probe(true);
  assert.notEqual(isolated.home, control.home);
  assert.equal(isolated.executable, control.executable);
  assert.ok(isolated.executable.startsWith(isolated.browserPath));
  const inherited = probe(false, isolated.browserPath);
  assert.equal(inherited.executable, control.executable);
  const override = join(home, "custom-browsers");
  assert.equal(probe(true, override).browserPath, override);
  assert.equal(probe(true, "0").browserPath, "0");
});

async function invoke(t: TestContext, argv: string[]): Promise<void> {
  const saved = process.argv;
  process.argv = [process.execPath, "fixture", ...argv];
  const exit = new Error("fixture exit");
  const exitMock = t.mock.method(process, "exit", () => { throw exit; });
  const output = t.mock.method(console, "log", () => {});
  try {
    await assert.rejects(main(), (error) => error === exit);
  } finally {
    exitMock.mock.restore();
    output.mock.restore();
    process.argv = saved;
  }
}

test("W1-T4068: serve and deploy-run stamp service and host_automation never operator", async (t) => {
  const saved = process.env.REMUDERO_PROCESS_ACTOR;
  const savedDaemon = process.env.REMUDERO_DAEMON_PROCESS;
  try {
    for (const [verb, actor] of [["serve", "service"], ["deploy-run", "host_automation"], ["daemon", "daemon"]]) {
      await invoke(t, [verb, "--help"]);
      assert.equal(deriveLedgerActor({ REMUDERO_PROCESS_ACTOR: process.env.REMUDERO_PROCESS_ACTOR }), actor);
    }
    delete process.env.REMUDERO_PROCESS_ACTOR;
    const output = t.mock.method(console, "error", () => {});
    assert.equal(await serveCommand(["--no-such-option"]), 2);
    output.mock.restore();
    assert.equal(deriveLedgerActor({ REMUDERO_PROCESS_ACTOR: process.env.REMUDERO_PROCESS_ACTOR }), "service");
  } finally {
    if (saved === undefined) delete process.env.REMUDERO_PROCESS_ACTOR;
    else process.env.REMUDERO_PROCESS_ACTOR = saved;
    if (savedDaemon === undefined) delete process.env.REMUDERO_DAEMON_PROCESS;
    else process.env.REMUDERO_DAEMON_PROCESS = savedDaemon;
  }
});

test("W1-T4068: test attribution refuses a live-root symlink and cannot spoof the row actor", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-ledger-deny-control-"));
  const live = join(root, "live");
  mkdirSync(live);
  const path = join(live, "ledger.ndjson");
  writeFileSync(path, "sentinel\n");
  symlinkSync(live, join(root, "alias"));
  const outsideTmpdir = join(root, "outside-tmpdir");
  symlinkSync(dirname(tmpdir()), outsideTmpdir);
  const saved = process.env.RMD_TEST_LIVE_DENY_ROOT;
  const override = process.env.RMD_ALLOW_LIVE_WRITES;
  process.env.RMD_TEST_LIVE_DENY_ROOT = live;
  process.env.RMD_ALLOW_LIVE_WRITES = "1";
  try {
    assert.throws(() => appendLedger(join(root, "alias", "ledger.ndjson"), { run_id: "r", task_id: "t", step: "probe" }), /REFUSED/);
    assert.throws(
      () => appendLedger(join(outsideTmpdir, "ledger.ndjson"), { run_id: "r", task_id: "t", step: "outside-temp" }),
      /REFUSED test append outside the temporary root/,
    );
    assert.equal(readFileSync(path, "utf8"), "sentinel\n");
    const scratch = join(root, "scratch", "ledger.ndjson");
    appendLedger(scratch, { run_id: "r", task_id: "t", step: "probe", actor: "operator_human" });
    assert.equal(JSON.parse(readFileSync(scratch, "utf8")).actor, "test");
  } finally {
    if (saved === undefined) delete process.env.RMD_TEST_LIVE_DENY_ROOT;
    else process.env.RMD_TEST_LIVE_DENY_ROOT = saved;
    if (override === undefined) delete process.env.RMD_ALLOW_LIVE_WRITES;
    else process.env.RMD_ALLOW_LIVE_WRITES = override;
  }
});

test("W1-T4068: a process with no TTY and no session marker stamps unknown", () => {
  assert.equal(deriveLedgerActor({}), "unknown");
  assert.equal(deriveLedgerActor({ CLAUDECODE: "1" }), "operator_ai");
  assert.equal(deriveLedgerActor({ CLAUDECODE: "0" }), "unknown");
  assert.equal(deriveLedgerActor({}, true), "operator_human");
  assert.equal(deriveLedgerActor({ CLAUDE_CODE_SESSION_ID: "session" }, true), "operator_ai");
  assert.equal(deriveLedgerActor({ REMUDERO_PROCESS_ACTOR: "operator_human" }), "unknown");
  assert.equal(deriveLedgerActor({ NODE_TEST_CONTEXT: "child-v8", REMUDERO_WORKER_SCOPE: "worker" }), "test");
  assert.equal(deriveLedgerActor({ REMUDERO_WORKER_SCOPE: "worker", REMUDERO_DAEMON_PROCESS: "1" }), "worker");
  assert.equal(deriveLedgerActor({ REMUDERO_DAEMON_PROCESS: "1" }), "daemon");
  for (const actor of ["service", "host_automation", "operator_human", "operator_ai", "test", "unknown"]) {
    assert.equal(ledgerRowActor({ actor }), actor);
  }
  assert.equal(ledgerRowActor({ actor: "invalid" }), "unknown");
});

test("W1-T4068: main under the test setup writes nothing to the production ledger", async (t) => {
  const config = loadConfig();
  assert.ok(config.root.startsWith(tmpdir() + "/"));
  assert.ok(configPath().startsWith(tmpdir() + "/"));
  const path = ledgerPathFor(config);
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  await invoke(t, ["--help"]);
  const added = readFileSync(path, "utf8").slice(before.length).trim().split("\n").map((raw) => JSON.parse(raw));
  assert.equal(added.length, 1);
  assert.equal(added[0].step, "cli.invoked");
  assert.equal(added[0].actor, "test");
  const production = join(process.env.RMD_TEST_LIVE_DENY_ROOT!, "state", "ledger.ndjson");
  assert.throws(() => appendLedger(production, { run_id: "test", task_id: "test", step: "cli.invoked" }), /REFUSED/);
  assert.throws(() => appendLedger(production, { run_id: "test", task_id: "test", step: "cli.invoked", actor: "operator_human" }, { actor: () => "worker" }), /REFUSED/);
  const saved = process.env.RMD_ALLOW_LIVE_WRITES;
  process.env.RMD_ALLOW_LIVE_WRITES = "1";
  try {
    assert.throws(() => appendLedger(production, { run_id: "test", task_id: "test", step: "cli.invoked" }), /REFUSED/);
  } finally {
    if (saved === undefined) delete process.env.RMD_ALLOW_LIVE_WRITES;
    else process.env.RMD_ALLOW_LIVE_WRITES = saved;
  }
});
