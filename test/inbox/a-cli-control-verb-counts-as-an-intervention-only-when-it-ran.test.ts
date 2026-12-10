import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import { deriveControlInterventions } from "#src/lib/operator-interventions.js";
import { UNKNOWN_COMMAND_EXIT_CODE } from "#src/cli/registry.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const T = (hhmmss: string) => `2026-12-07T${hhmmss}.000Z`;

const invoked = (verb: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ ts: T("02:54:53"), step: "cli.invoked", verb, actor: "operator_human", run_id: "CLI-1", task_id: "CLI", ...extra });
const completed = (verb: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ ts: T("02:54:54"), step: "cli.completed", verb, actor: "operator_human", run_id: "CLI-1", task_id: "CLI", ...extra });

/** A temp HOME whose config names a temp root, so the CLI writes its ledger under the temp directory only. */
function tempInstance(): { home: string; ledger: string } {
  const home = mkdtempSync(join(tmpdir(), "rmd-cli-outcome-"));
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(join(home, "root", "state"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root: join(home, "root"), claudeBin: "/bin/true" }));
  return { home, ledger: join(home, "root", "state", "ledger.ndjson") };
}

function readOutcomeRows(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function childEnv(home: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, RMD_SELF_SYNC_DONE: "1", GH_TOKEN: "", GH_APP_ID: "", GH_APP_PRIVATE_KEY: "", GH_APP_INSTALLATION_ID: "" };
}

function runCli(home: string, args: string[]): number | null {
  return spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "run-task.ts"), ...args], {
    cwd: REPO_ROOT, env: childEnv(home), encoding: "utf8", timeout: 120_000,
  }).status;
}

test("W1-T16296 criterion 1: an unregistered verb with a help argv and an exit-code-2 outcome is not an intervention", () => {
  const rows = [invoked("merge", { recognised: false, argv_shape: ["--help"] }), completed("merge", { recognised: false, dispatched: true, exit_code: 2 })];
  assert.deepEqual(deriveControlInterventions(rows), []);
  // the invocation row alone, as origin/main read it, is also not an intervention once it records recognised false
  assert.deepEqual(deriveControlInterventions([rows[0]!]), []);
});

test("W1-T16296 criterion 2: a recognised control verb is an intervention only when it was dispatched and exited 0", () => {
  const ran = deriveControlInterventions([invoked("stop", { recognised: true, argv_shape: [] }), completed("stop", { recognised: true, dispatched: true, exit_code: 0 })]);
  assert.deepEqual(ran.map((i) => [i.action, i.cause_class]), [["cli.stop", "cli-stop:no-recorded-cause"]]);
  const row = invoked("stop", { recognised: true, argv_shape: [] });
  assert.deepEqual(deriveControlInterventions([row, completed("stop", { recognised: true, dispatched: true, exit_code: 1 })]), [], "nonzero exit");
  assert.deepEqual(deriveControlInterventions([row, completed("stop", { recognised: true, dispatched: false, exit_code: 0 })]), [], "a help arm exits before dispatch");
  assert.deepEqual(deriveControlInterventions([row]), [], "no cli.completed row");
  assert.deepEqual(deriveControlInterventions([row, { ...completed("stop", { recognised: true, dispatched: true, exit_code: 0 }), run_id: "CLI-2" }]), [],
    "an outcome row of another run closes nothing");
  assert.deepEqual(deriveControlInterventions([{ ...row, actor_pid: 7 }, completed("stop", { recognised: true, dispatched: true, exit_code: 0, actor_pid: 8 })]), [],
    "an outcome row written by another process closes nothing");
});

test("W1-T16296 criterion 3: the CLI entry leaves the outcome row for an unknown verb, a help arm and a handler that exits itself", () => {
  const unknown = tempInstance();
  const helped = tempInstance();
  const exiting = tempInstance();
  const script = mkdtempSync(join(tmpdir(), "rmd-cli-outcome-script-"));
  try {
    assert.equal(runCli(unknown.home, ["merge"]), UNKNOWN_COMMAND_EXIT_CODE);
    const [unknownInvoked, unknownDone] = readOutcomeRows(unknown.ledger).filter((r) => r.step === "cli.invoked" || r.step === "cli.completed");
    assert.equal(unknownInvoked!.step, "cli.invoked");
    assert.equal(unknownInvoked!.verb, "merge");
    assert.equal(unknownInvoked!.recognised, false);
    assert.equal(unknownDone!.step, "cli.completed");
    assert.equal(unknownDone!.run_id, unknownInvoked!.run_id);
    assert.equal(unknownDone!.dispatched, true);
    assert.equal(unknownDone!.exit_code, UNKNOWN_COMMAND_EXIT_CODE);

    assert.equal(runCli(helped.home, ["stop", "--help"]), 0);
    const [helpInvoked, helpDone] = readOutcomeRows(helped.ledger).filter((r) => r.step === "cli.invoked" || r.step === "cli.completed");
    assert.equal(helpInvoked!.recognised, true);
    assert.equal(helpDone!.run_id, helpInvoked!.run_id);
    assert.equal(helpDone!.dispatched, false);
    assert.equal(helpDone!.exit_code, 0);

    // a handler that calls process.exit itself: main()'s own exit is never reached
    const entry = join(script, "exit-in-handler.mjs");
    writeFileSync(entry, [
      `import { main } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href)};`,
      "process.argv = [process.argv[0], 'rmd', 'stop'];",
      "await main({ dispatch: async () => { process.exit(7); } });",
    ].join("\n"));
    const status = spawnSync(process.execPath, ["--import", "tsx", entry], { cwd: REPO_ROOT, env: childEnv(exiting.home), encoding: "utf8", timeout: 120_000 }).status;
    assert.equal(status, 7);
    const [exitInvoked, exitDone] = readOutcomeRows(exiting.ledger).filter((r) => r.step === "cli.invoked" || r.step === "cli.completed");
    assert.equal(exitInvoked!.recognised, true);
    assert.equal(exitDone!.run_id, exitInvoked!.run_id);
    assert.equal(exitDone!.dispatched, true);
    assert.equal(exitDone!.exit_code, 7);
  } finally {
    for (const dir of [unknown.home, helped.home, exiting.home, script]) rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T16296 criterion 4: rows without recognised derive as before and no argument value reaches the ledger", () => {
  const legacy = deriveControlInterventions([invoked("release"), invoked("status", { run_id: "CLI-9" })]);
  assert.deepEqual(legacy.map((i) => [i.action, i.cause_class]), [["cli.release", "cli-release:no-recorded-cause"]]);
  const secret = "a-pr-number-or-message-4711";
  const home = tempInstance();
  try {
    assert.equal(runCli(home.home, ["merge", secret, "--flag"]), UNKNOWN_COMMAND_EXIT_CODE);
    const rows = readOutcomeRows(home.ledger).filter((r) => r.step === "cli.invoked" || r.step === "cli.completed");
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0]!.argv_shape, ["<arg>", "--flag"]);
    assert.equal(JSON.stringify(rows).includes(secret), false);
    const envelope = new Set(["ts", "host", "actor_pid", "actor", "actor_evidence", "writer_start", "task_id", "step"]);
    assert.deepEqual(Object.keys(rows[1]!).filter((k) => !envelope.has(k)).sort(), ["dispatched", "exit_code", "recognised", "run_id", "verb"]);
  } finally {
    rmSync(home.home, { recursive: true, force: true });
  }
});
