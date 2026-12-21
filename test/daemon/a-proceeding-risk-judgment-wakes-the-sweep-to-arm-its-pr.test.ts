import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// Read the new seams off the module namespaces, never as named imports: at a base without this task the suite still
// LOADS and each criterion reds on its own assertion.
import * as daemonModule from "#src/cli/commands/daemon.js";
import { wireSweepWakeToDaemon, type SweepWakeTimerDeps } from "#src/lib/github-event-wake.js";
import type { RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import * as sweepModule from "#test/helpers/sweep-test.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

// W1-T17475 — OBSERVED 2026-12-19 on core #22801: green and clean, the sweep held the arm twice for "risk judgment in
// flight for handed-off head becc3bb"; the judge's proceed decision landed at 16:27:04Z and nothing armed the PR until
// the 16:29Z pass. Over 12-16..12-19, 11 heads judged proceed then armed waited a median 8.9 min (max 13.8) between the
// decision and the arm: the judgment runs off the pass, and the daemon's loop slept on to its interval. A proceeding
// judgment for a head still open now wakes that sleep through the daemon's own sweep wake wiring.

const NOW = Date.parse("2026-12-19T16:20:00Z");
const POLL_INTERVAL_MS = 4 * 60_000;
const TURNS = 50;

function prUrl(n: number): string {
  return `https://github.com/craigoley/remudero/pull/${n}`;
}

function headOf(n: number): string {
  return `becc3bb${n}`.padEnd(40, "0");
}

function greenPr(n: number): OpenPrView {
  return {
    prNumber: n,
    prUrl: prUrl(n),
    taskId: `W1-T${n}`,
    reviewState: "success",
    checksState: "green",
    unmetCriteria: [],
    priorStrikes: 0,
    lastActivityAt: "2026-12-19T16:00:00Z",
    headSha: headOf(n),
    autoMergeArmed: false,
  };
}

/** The rows a run that opened the PR and yielded it leaves: its `handed_off` verdict and the live review verdict. */
function handedOffRows(n: number): Array<Record<string, unknown>> {
  return [
    { ts: "2026-12-19T15:50:00.000Z", run_id: `RUN-${n}`, task_id: `W1-T${n}`, step: "verdict", verdict: "handed_off",
      pr_url: prUrl(n), reason: "pr_open_yield", head_sha: headOf(n) },
    { ts: "2026-12-19T16:10:00.000Z", run_id: `REVIEW-${n}`, task_id: `W1-T${n}`, step: "review.posted",
      pr_url: prUrl(n), head_sha: headOf(n), capped: false, plan_only: false },
  ];
}

async function turns(n = TURNS): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** The daemon wake's timer seam, advanced by hand: a sleep that ends with the clock unmoved ended on a wake. */
class HandTimers implements SweepWakeTimerDeps {
  nowMs = 0;
  #next = 1;
  readonly #pending = new Map<number, { at: number; fire: () => void }>();
  setTimer(fire: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#pending.set(id, { at: this.nowMs + ms, fire });
    return id;
  }
  clearTimer(handle: unknown): void {
    this.#pending.delete(handle as number);
  }
  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      const due = [...this.#pending.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      this.nowMs = due[1].at;
      this.#pending.delete(due[0]);
      due[1].fire();
    }
    this.nowMs = target;
  }
}

/** The REAL daemon wake wiring over a private state root, its fs.watch stubbed (no marker is ever written here). */
function realWakeWiring(root: string, timers: HandTimers) {
  const watcher = new EventEmitter() as FSWatcher;
  watcher.close = () => {};
  return wireSweepWakeToDaemon(root, () => {}, (() => watcher) as unknown as typeof import("node:fs").watch,
    { timers, now: () => timers.nowMs });
}

/** Track one sleep: whether it has ended, and how. */
function watchSleep(sleep: Promise<"wake" | "timeout">) {
  const seen: { result?: "wake" | "timeout" } = {};
  void sleep.then((result) => { seen.result = result; });
  return seen;
}

type Verdicts = Map<number, Deferred<RiskJudgeVerdict>>;

/** The sweep's REAL handed-off-head judge (`riskJudgeHandedOffHead` → `runRiskJudge`) with only the model call deferred,
 *  so the `risk_judge.decision` and `risk_judge.escalated` rows are the ones production writes. */
function realJudge(verdicts: Verdicts, lines: Array<Record<string, unknown>>): SweepDeps["judgeHandedOffHead"] {
  return sweepModule.riskJudgeHandedOffHead((pr) => ({
    input: { change: { description: pr.prUrl }, gatesState: {}, planContext: { taskId: pr.taskId } },
    orchestrator: {
      judge: () => {
        const d = deferred<RiskJudgeVerdict>();
        verdicts.set(pr.prNumber, d);
        return d.promise;
      },
      escalate: () => "https://github.com/craigoley/remudero/issues/17475",
      log: (step, extra) => { lines.push({ ts: "2026-12-19T16:27:04.000Z", run_id: "SWEEP-17475", step, ...extra }); },
    },
  }));
}

interface Harness {
  deps: SweepDeps;
  lines: Array<Record<string, unknown>>;
  armed: string[];
  verdicts: Verdicts;
  ledgerPath: string;
  dir: string;
}

/** A sweep over production-shaped rows. With no `pool` it reaches its judgments exactly as the daemon's sweep does:
 *  through the pool kept for its ledger path. */
function harness(numbers: number[], pool?: sweepModule.HandedOffHeadJudgmentPool): Harness {
  const lines = numbers.flatMap(handedOffRows);
  const armed: string[] = [];
  const verdicts: Verdicts = new Map();
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17475-`));
  const ledgerPath = join(dir, "ledger.ndjson");
  return {
    lines, armed, verdicts, ledgerPath, dir,
    deps: {
      arm: (pr) => { armed.push(`${pr.prNumber}@${pr.headSha}`); },
      close: () => {},
      dispatchFix: () => {},
      escalate: () => {},
      ledgerPath,
      runId: "SWEEP-17475",
      now: () => NOW,
      readLedger: () => lines,
      log: (step, extra = {}) => { lines.push({ ts: "2026-12-19T16:20:00.000Z", run_id: "SWEEP-17475", step, ...extra }); },
      judgeHandedOffHead: realJudge(verdicts, lines),
      ...(pool === undefined ? {} : { handedOffHeadJudgments: pool }),
    },
  };
}

function holds(h: Harness): string[] {
  return readLedgerLines(h.ledgerPath).filter((l) => l.step === "sweep.disposed")
    .map((l) => `${String(l.pr_number)}:${String(l.stand_down_reason ?? "acted")}`);
}

const LOW: RiskJudgeVerdict = { verdict: "low", confidence: 0.98, reasons: ["a contained change to the deny floor"] };
const HIGH: RiskJudgeVerdict = { verdict: "high", confidence: 0.95, reasons: ["widens a merge gate"] };

/** The daemon's wiring of its sweep's judgment pool to its wake, read off the module (absent at a base without it). */
function daemonWiring(): (ledgerPath: string, wiring: { wakeLocal?: () => void }) => () => void {
  const wire = (daemonModule as Record<string, unknown>).wakeTheSweepOnAProceedingJudgment;
  assert.equal(typeof wire, "function", "the daemon wires its sweep's judgment pool to its sweep wake");
  return wire as (ledgerPath: string, wiring: { wakeLocal?: () => void }) => () => void;
}

test("W1-T17475 criterion 1: a handed-off head's judgment that settles proceed while its head is open requests exactly one sweep wake through the daemon's wake wiring", async () => {
  const n = 22801;
  const h = harness([n]);
  const requests: string[] = [];
  const unwire = daemonWiring()(h.ledgerPath, { wakeLocal: () => { requests.push("wake"); } });
  try {
    const first = await runSweep([greenPr(n)], h.deps);
    assert.equal(first.actions[0]?.acted, false, "the pass holds the arm while the judgment is in flight");
    assert.match(holds(h)[0], /risk judgment in flight for handed-off head becc3bb/);
    assert.deepEqual(requests, [], "an in-flight judgment requests no wake");

    h.verdicts.get(n)!.resolve(LOW);
    await turns();
    const decision = h.lines.find((l) => l.step === "risk_judge.decision" && l.pr_number === n);
    assert.equal(decision?.action, "proceed", "the judge's proceed decision row landed, as production writes it");
    assert.deepEqual(requests, ["wake"], "the proceeding judgment requested one sweep wake");

    await runSweep([greenPr(n)], h.deps);
    assert.deepEqual(h.armed, [`${n}@${headOf(n)}`], "the woken pass reads the settled judgment and arms the head");
    assert.deepEqual(requests, ["wake"], "one wake per settled head: the pass that reads it requests none");
  } finally {
    unwire();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("W1-T17475 criterion 2: the daemon's sleep between passes ends on the proceeding judgment's wake, before its interval, and the next pass arms the head", async () => {
  const n = 22854;
  const h = harness([n]);
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17475-root-`));
  const timers = new HandTimers();
  const wiring = realWakeWiring(root, timers);
  const unwire = daemonWiring()(h.ledgerPath, wiring);
  try {
    assert.equal(typeof (wiring as { wakeLocal?: unknown }).wakeLocal, "function", "the daemon's wake wiring exposes a local wake");
    wiring.acknowledge(); // runDaemon claims the wake as the pass is admitted
    await runSweep([greenPr(n)], h.deps);
    assert.deepEqual(h.armed, [], "held while in flight");

    const slept = watchSleep(wiring.sleep(POLL_INTERVAL_MS));
    await turns();
    assert.equal(slept.result, undefined, "with nothing pending the daemon sleeps");

    h.verdicts.get(n)!.resolve(LOW);
    await turns();
    if (slept.result === undefined) timers.advance(POLL_INTERVAL_MS);
    await turns(5);
    assert.equal(slept.result, "wake", "the sleep ended on the judgment's wake, not on its interval");

    wiring.acknowledge();
    await runSweep([greenPr(n)], h.deps);
    assert.deepEqual(h.armed, [`${n}@${headOf(n)}`], "the next pass reads the settled judgment and arms the head");

    const after = watchSleep(wiring.sleep(POLL_INTERVAL_MS));
    await turns();
    assert.equal(after.result, undefined, "the wake was claimed by the pass it started: the next sleep runs to its interval");
    timers.advance(POLL_INTERVAL_MS);
    await turns(5);
    assert.equal(after.result, "timeout");
  } finally {
    unwire();
    wiring.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("W1-T17475 criterion 2: a wake while a pass runs is the signal's one pending level, so the next sleep ends at once and no further pass is started", async () => {
  const [a, b] = [22861, 22862];
  const h = harness([a, b]);
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17475-root-`));
  const timers = new HandTimers();
  const wiring = realWakeWiring(root, timers);
  const unwire = daemonWiring()(h.ledgerPath, wiring);
  try {
    wiring.acknowledge();
    await runSweep([greenPr(a), greenPr(b)], h.deps);
    // Both judgments land while a pass is running: no sleep is waiting, so each wake raises the same pending level.
    wiring.acknowledge();
    const running = runSweep([greenPr(a), greenPr(b)], h.deps);
    h.verdicts.get(a)!.resolve(LOW);
    h.verdicts.get(b)!.resolve(LOW);
    await running;
    await turns();

    const first = watchSleep(wiring.sleep(POLL_INTERVAL_MS));
    await turns(5);
    assert.equal(first.result, "wake", "the wake raised during the pass ends the next sleep at once");
    const second = watchSleep(wiring.sleep(POLL_INTERVAL_MS));
    await turns();
    assert.equal(second.result, undefined, "two wakes during one pass coalesce: one level, one further pass");
    timers.advance(POLL_INTERVAL_MS);
    await turns(5);
    assert.equal(second.result, "timeout");
  } finally {
    unwire();
    wiring.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(h.dir, { recursive: true, force: true });
  }
});

/** One scripted run of the four outcomes that must not wake; the pool's bound is fired by hand. */
async function noWakeScenario(wired: boolean): Promise<{ requests: string[]; holds: string[]; armed: string[] }> {
  const [escalates, unavailable, expires, closes] = [22871, 22872, 22873, 22874];
  const requests: string[] = [];
  const pool = sweepModule.handedOffHeadJudgmentPool({ limit: 4, schedule: () => () => {} });
  if (wired) (pool as { onProceed?: (key: string) => void }).onProceed = (key) => { requests.push(key); };
  const h = harness([escalates, unavailable, expires, closes], pool);
  try {
    const all = [escalates, unavailable, expires, closes].map(greenPr);
    await runSweep(all, h.deps);
    // A full pass over the open set without `closes`: its head is no longer open.
    await runSweep(all.filter((pr) => pr.prNumber !== closes), h.deps);
    h.verdicts.get(escalates)!.resolve(HIGH);
    h.verdicts.get(unavailable)!.reject(new Error("judge process exited 1"));
    pool.flights.get(`${expires}@${headOf(expires)}`)!.expire!();
    h.verdicts.get(expires)!.resolve(LOW); // a late answer after the bound fired
    h.verdicts.get(closes)!.resolve(LOW);
    await turns();
    await runSweep(all.filter((pr) => pr.prNumber !== closes), h.deps);
    return { requests, holds: holds(h), armed: h.armed };
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
}

test("W1-T17475 criterion 3: a judgment that escalates, is unavailable, outlives its bound or belongs to a head no longer open requests no wake, and every arm or hold decision matches the unwired pool", async () => {
  const unwired = await noWakeScenario(false);
  const wired = await noWakeScenario(true);
  assert.deepEqual(wired.requests, [], "none of the four outcomes requests a wake");
  assert.equal(unwired.holds.length, 10, "the scenario disposed every open head on each of its three passes");
  assert.deepEqual(wired.holds, unwired.holds, "every arm or hold decision is the same as without the wake");
  assert.deepEqual(wired.armed, unwired.armed);
  const last = wired.holds.slice(-3);
  assert.match(last[0], /^22871:risk judge escalated this head, no operator override recorded/);
  assert.match(last[1], /^22872:risk judgment in flight/, "an unavailable judgment is asked again");
  assert.match(last[2], /^22873:risk judgment in flight/, "a judgment past its bound is asked again");
});

test("W1-T17475 criterion 3: the same scenario with a proceeding open head wakes once and arms exactly as the unwired pool does", async () => {
  const run = async (wired: boolean) => {
    const n = 22881;
    const requests: string[] = [];
    const pool = sweepModule.handedOffHeadJudgmentPool({ schedule: () => () => {} });
    if (wired) (pool as { onProceed?: (key: string) => void }).onProceed = (key) => { requests.push(key); };
    const h = harness([n], pool);
    try {
      await runSweep([greenPr(n)], h.deps);
      h.verdicts.get(n)!.resolve(LOW);
      await turns();
      await runSweep([greenPr(n)], h.deps);
      return { requests, holds: holds(h), armed: h.armed };
    } finally {
      rmSync(h.dir, { recursive: true, force: true });
    }
  };
  const unwired = await run(false);
  const wired = await run(true);
  assert.deepEqual(wired.requests, [`22881@${headOf(22881)}`], "the one wake names the settled head");
  assert.deepEqual(wired.holds, unwired.holds);
  assert.deepEqual(wired.armed, unwired.armed);
  assert.deepEqual(wired.armed, [`22881@${headOf(22881)}`]);
});

test("W1-T17475: a wake wiring without a local wake is tolerated, and an unwired pool requests no wake", async () => {
  const [n, m] = [22891, 22892];
  const h = harness([n, m]);
  const requests: string[] = [];
  const wire = daemonWiring();
  const unwireBare = wire(h.ledgerPath, {});
  try {
    await runSweep([greenPr(n)], h.deps);
    h.verdicts.get(n)!.resolve(LOW);
    await turns();
    assert.equal(h.lines.filter((l) => l.step === "risk_judge.decision").length, 1, "the judgment settled with nothing to wake");
    unwireBare();
    const unwire = wire(h.ledgerPath, { wakeLocal: () => { requests.push("wake"); } });
    unwire();
    unwire(); // idempotent
    await runSweep([greenPr(m)], h.deps);
    h.verdicts.get(m)!.resolve(LOW);
    await turns();
    assert.equal(h.lines.filter((l) => l.step === "risk_judge.decision").length, 2, "the second judgment settled proceed");
    assert.deepEqual(requests, [], "an unwired pool requests no wake");
  } finally {
    unwireBare();
    rmSync(h.dir, { recursive: true, force: true });
  }
});
