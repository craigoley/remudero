import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SignalDrain } from "#src/lib/daemon.js";
import { daemonCommand } from "#src/run-task.js";

type Row = Record<string, unknown>;

async function withDaemonHome(body: (paths: { root: string; planPath: string }) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "rmd-signal-drain-"));
  const oldHome = process.env.HOME;
  const root = join(home, "Remudero");
  const planPath = join(home, "tasks.yaml");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  writeFileSync(planPath, "[]\n");
  utimesSync(home, new Date(), new Date());
  process.env.HOME = home;
  try { await body({ root, planPath }); } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
}

const ledgerRows = (root: string): Row[] =>
  readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);

test("W1-T15427 criterion 1: a SIGTERM ledgers its exit, then holds the lock and the exit until the drain settles", async () => {
  await withDaemonHome(async ({ root, planPath }) => {
    const reRaised: NodeJS.Signals[] = [];
    let finish!: () => void;
    const drainedWith: NodeJS.Signals[] = [];
    const drain: SignalDrain = async (signal) => { drainedWith.push(signal); await new Promise<void>(resolve => { finish = resolve; }); };
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      processKill: (_pid, signal) => { reRaised.push(signal); return true; },
      runDaemon: async (_plan, deps) => {
        const withdraw = deps.registerSignalDrain!(drain);
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        assert.deepEqual(drainedWith, ["SIGTERM"]);
        const exit = ledgerRows(root).find(r => r.step === "daemon.signal_exit");
        assert.equal(exit?.drain, "begun", "the exit row is ledgered before the drain, as a kill may end it");
        assert.deepEqual(reRaised, [], "the signal is not re-raised while the drain runs");
        assert.ok(existsSync(join(root, "state", "drain.lock")), "the drain lock is held through the drain");
        finish();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(reRaised, ["SIGTERM"], "the signal is re-raised once the drain settles");
        assert.equal(existsSync(join(root, "state", "drain.lock")), false);
        withdraw();
        return { attempted: [], merged: [], stopReason: "stopped" as const, costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
  });
});

test("W1-T15427 criterion 1: a second signal during the drain exits at once, as the first did before", async () => {
  await withDaemonHome(async ({ planPath }) => {
    const reRaised: NodeJS.Signals[] = [];
    const drain: SignalDrain = () => new Promise<void>(() => {});
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      processKill: (_pid, signal) => { reRaised.push(signal); return true; },
      runDaemon: async (_plan, deps) => {
        deps.registerSignalDrain!(drain);
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        assert.deepEqual(reRaised, []);
        // The first exit path removed the listeners before re-raising, so the cleanup's removal is idempotent.
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        assert.deepEqual(reRaised, ["SIGTERM"]);
        return { attempted: [], merged: [], stopReason: "stopped" as const, costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
  });
});
