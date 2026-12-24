import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

import { buildLedgerCompactionDaemonHooks, daemonCommand, lastLedgerCompactionFiredAtMs } from "../src/run-task.js";
import { fixedClock } from "../src/lib/clock.js";
import { loadConfig } from "../src/lib/config.js";
import type { LedgerCompactCommandDeps } from "../src/lib/ledger-compact.js";
import { runDaemon, type DaemonDeps, type DaemonSummary } from "#src/lib/daemon.js";
import { requestRestartInPlace, restartInPlaceFilePath } from "#src/lib/fleet-control.js";
import { readLedgerUnionRawLinesSync } from "#src/lib/ledger-union.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Compactor = (rest: string[], deps: LedgerCompactCommandDeps) => number;

// W1-T3368's original test drove `runDaemon` with manually injected compaction functions. That
// proves the loop consumer, but not the production composition root that has to supply them. This
// suite builds the real self-target daemon command, captures the real dependency object, and runs
// its bounded compactor against a disposable state directory.

function fixtureHome(): { home: string; planPath: string; stateDir: string } {
  const home = mkdtempSync(join(tmpdir(), "rmd-daemon-ledger-compaction-"));
  const root = join(home, "Remudero");
  const stateDir = join(root, "state");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(home, ".config", "remudero", "config.json"),
    JSON.stringify({ claudeBin: "/bin/true", root }),
  );
  const planPath = join(home, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  return { home, planPath, stateDir };
}

function writeOverboundCorpus(stateDir: string): void {
  const row = `${JSON.stringify({ ts: "2020-01-01T00:00:00.000Z", step: "fixture" })}\n`;
  // 401 is one above W1-T3368's measured 400-archive trigger. The production floor must admit
  // a corpus that is older than one day but younger than the operator CLI's seven-day default.
  const fourDaysAgoMs = Date.now() - 4 * 24 * 60 * 60_000;
  for (let i = 0; i < 401; i += 1) {
    const stamp = new Date(fourDaysAgoMs - i).toISOString().replaceAll(":", "-").replace(".", "-");
    writeFileSync(join(stateDir, `ledger.${stamp}.ndjson`), row);
  }
}

const sweepFixtureDeps = () => ({
  ...hostIndependentDaemonDeps(),
  refreshMerged: () => () => false,
  runOne: async () => assert.fail("the plan is empty"),
  sleep: (ms: number) => sleep(ms),
});
const sweepFixtureOpts = { pollIntervalMs: 10, sweepWallClockBoundMs: 500 };

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("W1-T14480 criterion 1: full sweeps start and settle within their bound during a held compaction", async () => {
  const release = deferred();
  let stop = false;
  let active = false;
  let released = false;
  let runs = 0;
  let starts = 0;
  const settled: Array<Record<string, unknown>> = [];
  const watchdog = setTimeout(() => { stop = true; release.resolve(); }, 2_000);
  try {
    await runDaemon(loadPlanFromYaml("[]", "sweep overlap fixture"), {
      ...sweepFixtureDeps(),
      checkStop: () => stop ? "fixture finished" : undefined,
      checkLedgerCompaction: () => ({ fire: !released, overBound: true, reason: "fixture pressure" }),
      runLedgerCompaction: async () => {
        runs++;
        active = true;
        await release.promise;
        active = false;
        return undefined;
      },
      sweep: () => { if (active) starts++; },
      log: (step, fields = {}) => {
        if (step === "daemon.sweep.settled" && active) {
          settled.push(fields);
          if (settled.length === 2) {
            released = true;
            release.resolve();
          }
        }
        if (step === "ledger_compaction.nothing_eligible") stop = true;
      },
    }, sweepFixtureOpts);
  } finally {
    clearTimeout(watchdog);
    release.resolve();
  }
  assert.equal(starts, 2, "two full passes start while the compaction is still held");
  assert.equal(runs, 1, "the iteration and due timer share one compaction flight");
  assert.equal(settled.length, 2);
  for (const row of settled) {
    assert.equal(row.abandoned, false);
    assert.ok(Number(row.elapsed_ms) < Number(row.bound_ms));
  }
});

test("W1-T14480 criterion 2: the real daemon compactor preserves the ledger union while sweeps continue", async () => {
  const { home, planPath, stateDir } = fixtureHome();
  writeOverboundCorpus(stateDir);
  const old = new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString();
  const archive = join(stateDir, `ledger.${old.replace(/[:.]/g, "-")}.ndjson.gz`);
  const archivedRow = JSON.stringify({ ts: old, step: "fixture.gz" });
  const liveRow = JSON.stringify({ ts: new Date().toISOString(), step: "fixture.live" });
  writeFileSync(archive, gzipSync(`${archivedRow}\n`));
  writeFileSync(join(stateDir, "ledger.ndjson"), `${liveRow}\n`);
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  let captured: DaemonDeps | undefined;
  try {
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
        captured = deps;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  }

  try {
    assert.ok(captured, "the real daemonCommand composition root reached runDaemon");
    assert.equal(typeof captured.checkLedgerCompaction, "function", "the pressure check reaches the live daemon");
    assert.equal(typeof captured.runLedgerCompaction, "function", "the bounded runner reaches the live daemon");

    const decision = captured.checkLedgerCompaction!();
    assert.equal(decision.fire, true, decision.reason);
    assert.match(decision.reason, /402 archive\(s\) > 400/);
    const before = readLedgerUnionRawLinesSync(stateDir, { refuseIncomplete: true });
    assert.equal(before.ok, true);
    assert.ok(before.rawLines.includes(archivedRow) && before.rawLines.includes(liveRow));

    const release = deferred();
    let started = false;
    let sweptDuringCompaction = false;
    let stop = false;
    let outcome: Awaited<ReturnType<NonNullable<DaemonDeps["runLedgerCompaction"]>>>;
    const watchdog = setTimeout(() => release.resolve(), 2_000);
    try {
      await runDaemon(loadPlanFromYaml("[]", "ledger union fixture"), {
        ...sweepFixtureDeps(),
        checkStop: () => stop ? "fixture finished" : undefined,
        checkLedgerCompaction: captured.checkLedgerCompaction,
        runLedgerCompaction: async () => {
          started = true;
          const work = captured!.runLedgerCompaction!();
          [, outcome] = await Promise.all([release.promise, work]);
          return outcome;
        },
        sweep: () => {
          if (!started) return;
          sweptDuringCompaction = true;
          release.resolve();
        },
        log: (step) => {
          if (step === "ledger_compaction.ran" || step === "ledger_compaction.run_failed") stop = true;
        },
      }, sweepFixtureOpts);
    } finally {
      clearTimeout(watchdog);
    }
    assert.equal(sweptDuringCompaction, true, "the next sweep entered before the compactor was released");
    assert.deepEqual(
      outcome && {
        sourceCount: outcome.sourceCount,
        rowsWritten: outcome.rowsWritten,
        duplicatesCollapsed: outcome.duplicatesCollapsed,
      },
      { sourceCount: 402, rowsWritten: 2, duplicatesCollapsed: 400 },
      "the real production hook invokes exactly one pass over every archive the byte budget admits",
    );
    assert.ok(outcome?.archiveName, "the outcome names the durable replacement archive");
    assert.ok(existsSync(join(stateDir, outcome!.archiveName)), "the replacement was atomically written in the configured state dir");
    const after = readLedgerUnionRawLinesSync(stateDir, { refuseIncomplete: true });
    assert.equal(after.ok, true);
    assert.deepEqual(after.rawLines.sort(), before.rawLines.sort());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("W1-T14480 criterion 3: an overdue sweep reports the last step once before it settles", async (t) => {
  const boundMs = 40;
  const realSetTimeout = globalThis.setTimeout;
  let wokeEarly = false;
  t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const timer = realSetTimeout(callback, delay, ...args);
    if (delay === boundMs && !wokeEarly) {
      wokeEarly = true;
      // Wake the first bound timer in the same turn to exercise the early callback path.
      clearTimeout(timer);
      queueMicrotask(() => callback(...args));
    }
    return timer;
  });
  const release = deferred();
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  let stop = false;
  let lastStep: string | undefined;
  await runDaemon(loadPlanFromYaml("[]", "overdue sweep fixture"), {
    ...sweepFixtureDeps(),
    checkStop: () => stop ? "fixture finished" : undefined,
    sweep: () => {
      lastStep = "sweep.full_prelude";
      return release.promise;
    },
    lastStepBeforeBlock: () => lastStep,
    log: (step, fields = {}) => {
      rows.push({ step, fields });
      if (step === "daemon.sweep.abandoned") {
        release.resolve();
        stop = true;
      }
    },
  }, { pollIntervalMs: 10, sweepWallClockBoundMs: boundMs });
  const overdue = rows.filter(({ step }) => step === "daemon.sweep_overdue");
  assert.ok(wokeEarly);
  assert.equal(overdue.length, 1);
  assert.equal(overdue[0]!.fields.last_step, "sweep.full_prelude");
  assert.equal(overdue[0]!.fields.bound_ms, boundMs);
  assert.ok(Number(overdue[0]!.fields.elapsed_ms) >= boundMs);
  assert.ok(rows.indexOf(overdue[0]!) < rows.findIndex(({ step }) => step === "daemon.sweep.settled"));
});

test("a sweep that blocks the timer still reports an overrun when it settles", async () => {
  let stop = false;
  const overdue: Array<Record<string, unknown>> = [];
  await runDaemon(loadPlanFromYaml("[]", "blocked sweep timer fixture"), {
    ...sweepFixtureDeps(),
    checkStop: () => stop ? "fixture finished" : undefined,
    sweep: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40); },
    log: (step, fields = {}) => {
      if (step === "daemon.sweep_overdue") overdue.push(fields);
      if (step === "daemon.sweep.settled") stop = true;
    },
  }, { pollIntervalMs: 10, sweepWallClockBoundMs: 20 });
  assert.equal(overdue.length, 1);
  assert.equal(overdue[0]!.last_step, "daemon.sweep.started");
  assert.ok(Number(overdue[0]!.elapsed_ms) > 20);
});

test("W1-T3959: daemonCommand wires durable terminal refusal reads from the configured state root", async () => {
  const { home, planPath, stateDir } = fixtureHome();
  const repairDir = join(stateDir, "dispatch-repair");
  mkdirSync(repairDir, { recursive: true });
  writeFileSync(
    join(repairDir, "W1-T3959.json"),
    JSON.stringify({
      verdict: "fixture terminal verdict",
      attempts: 2,
      escalated: true,
      preDispatchContractRevision: "pre-dispatch-v1:fixture-contract",
    }),
  );

  const oldHome = process.env.HOME;
  process.env.HOME = home;
  let captured: DaemonDeps | undefined;
  try {
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
        captured = deps;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  }

  try {
    assert.ok(captured, "the real daemon command reached its injected loop");
    assert.deepEqual(
      [...captured.readTerminalPreDispatchRefusalRevisions!()],
      [["W1-T3959", "pre-dispatch-v1:fixture-contract"]],
      "the real composition root reads terminal refusal revisions from config.root/state, not an in-memory test map",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("lastLedgerCompactionFiredAtMs: only a valid latest fire row throttles a later daemon tick", () => {
  const first = "2026-09-12T00:00:00.000Z";
  const latest = "2026-09-12T00:30:00.000Z";
  const rows = [
    JSON.stringify({ ts: first, step: "ledger_compaction.fired" }),
    '{"step":"ledger_compaction.fired"',
    JSON.stringify({ ts: "not-a-date", step: "ledger_compaction.fired" }),
    JSON.stringify({ ts: latest, step: "ledger_compaction.fired" }),
    JSON.stringify({ ts: "2026-09-12T01:00:00.000Z", step: "ledger_compaction.ran" }),
  ];
  assert.equal(lastLedgerCompactionFiredAtMs(rows), Date.parse(latest));
  assert.equal(lastLedgerCompactionFiredAtMs(['{"step":"ledger_compaction.fired"']), undefined, "a torn row must not invent a throttle marker");
});

test("buildLedgerCompactionDaemonHooks: the shared Clock port controls the compaction cooldown", () => {
  const { home, stateDir } = fixtureHome();
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    writeOverboundCorpus(stateDir);
    const lastFired = "2026-09-12T00:00:00.000Z";
    writeFileSync(join(stateDir, "ledger.ndjson"), `${JSON.stringify({ ts: lastFired, step: "ledger_compaction.fired" })}\n`);
    const hooks = buildLedgerCompactionDaemonHooks({
      config: loadConfig(),
      clock: fixedClock(Date.parse(lastFired) + 15 * 60_000),
    });
    const decision = hooks.checkLedgerCompaction();
    assert.equal(decision.fire, false);
    assert.equal(decision.overBound, true);
    assert.match(decision.reason, /throttled — last compaction 900s ago/);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("buildLedgerCompactionDaemonHooks: an untrustworthy compactor outcome fails loudly instead of reading as a completed pass", async () => {
  const { home } = fixtureHome();
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const config = loadConfig();
    const cases: Array<{
      name: string;
      compact: Compactor;
      expected: RegExp;
    }> = [
      {
        name: "nonzero exit",
        compact: (_rest, deps) => {
          deps.error?.("fixture compactor write failed");
          return 1;
        },
        expected: /fixture compactor write failed/,
      },
      { name: "missing report", compact: () => 0, expected: /without its required outcome report/ },
      {
        name: "unreadable report",
        compact: (_rest, deps) => {
          deps.out?.("not json");
          return 0;
        },
        expected: /unreadable outcome report/,
      },
      {
        name: "invalid report schema",
        compact: (_rest, deps) => {
          deps.out?.(JSON.stringify({ sourceCount: 1 }));
          return 0;
        },
        expected: /invalid outcome report/,
      },
    ];
    for (const scenario of cases) {
      const hooks = buildLedgerCompactionDaemonHooks({ config, compact: scenario.compact });
      await assert.rejects(hooks.runLedgerCompaction(), scenario.expected, scenario.name);
    }
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});


test("daemonCommand supplies the bounded review timing memo independently of idle demand", async (t) => {
  const memo = await import("#src/lib/sweep.js");
  const { home, planPath } = fixtureHome(), oldHome = process.env.HOME;
  memo.resetIdleReviewMemo(); process.env.HOME = home;
  let captured: DaemonDeps | undefined;
  t.after(() => { memo.resetIdleReviewMemo(); rmSync(home, { recursive: true, force: true }); });
  try {
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
        captured = deps;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
    assert.equal(typeof captured?.readReviewMedianMs, "function");
    assert.equal(captured!.readReviewMedianMs!(), undefined);
    memo.noteReviewDuration(480_000);
    assert.equal(captured!.readIdleReviewDemand!(), undefined);
    assert.equal(captured!.readReviewMedianMs!(), 480_000);
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  }
});

test("W1-T11327: daemonCommand wires a one-shot restart request stamped with its loaded code sha", async () => {
  const { home, planPath, stateDir } = fixtureHome();
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  let captured: DaemonDeps | undefined;
  try {
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
        captured = deps;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
    assert.ok(captured, "the command passed DaemonDeps to runDaemon");
    assert.equal(typeof captured.consumeRestartRequest, "function");

    const root = join(stateDir, "..");
    const marker = requestRestartInPlace(root, "progress-watchdog");
    assert.deepEqual(captured.consumeRestartRequest?.(), {
      ...marker,
      codeSha: execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    });
    assert.equal(captured.consumeRestartRequest?.(), null, "the real command wiring consumes the marker once");
    assert.equal(existsSync(restartInPlaceFilePath(root)), false, "the marker is deleted after consumption");
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});
