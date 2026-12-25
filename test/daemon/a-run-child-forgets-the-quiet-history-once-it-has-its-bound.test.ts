// W1-T18925. OBSERVED 2026-12-25 on core: a build's process held the 245,440 ledger rows its quiet bound is derived from
// until it ended, over 90 MB after a full collection, while it only waited for its agent. These tests pin that a run
// child forgets them once it has its bound, that a second agent's bound comes out the same, and that the daemon, which
// derives one bound after another, still keeps them.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { fullCollection } from "#src/lib/daemon-memory-policy.js";
import {
  createQuietBoundHistory, quietHistoryOptions, runQuietWorkerWatchdog, QUIET_BASIS_LEDGER_STEP, QUIET_JUDGED_LEDGER_STEP,
  type QuietBoundHistory,
} from "#src/lib/quiet-worker-watchdog.js";
import { createEscalationTriageHistoryReader } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const FLOOR_MS = 30_000;
const T0 = Date.parse("2026-10-01T00:00:00.000Z");
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();

/** Quiet spells of 40, 90 and 120 s, over a rotated file and the live one. */
function corpus(t: TestContext): string {
  const spell = (run: string, s: number, gap: number): Array<Record<string, unknown>> => [
    { ts: at(s), run_id: run, step: "worker.assignment", worker_assignment: { selected: { provider: "claude" } } },
    { ts: at(s + 1), run_id: run, step: "worker.state", state: "quiet" },
    { ts: at(s + 1 + gap), run_id: run, step: "worker.state", state: "working" },
  ];
  const fixture = writeLedger(spell("R3", 2000, 120), { rotations: [{ at: at(999), gz: true, rows: [...spell("R1", 0, 40), ...spell("R2", 200, 90)] }] });
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
  return fixture.dir;
}

/** The production history, which also remembers each pass's rows weakly: a test can ask whether anything still holds them. */
function watchedHistory(): { history: QuietBoundHistory; held: () => Promise<number> } {
  const seen: Array<WeakRef<object>> = [];
  const real = createQuietBoundHistory({ holder: "test.quiet-history-release", createReader: createEscalationTriageHistoryReader });
  const history = Object.assign(async (stateDir: string) => {
    const read = await real(stateDir);
    for (const row of read.rows) seen.push(new WeakRef(row));
    return read;
  }, { release: real.release });
  const held = async (): Promise<number> => {
    // A WeakRef's target lives until the job that made the reference ends.
    await new Promise((resolve) => setImmediate(resolve));
    fullCollection();
    return seen.filter((ref) => ref.deref() !== undefined).length;
  };
  return { history, held };
}

/** One agent's watchdog on a fake clock, already past the quiet floor. */
function agent(dir: string, history: QuietBoundHistory, collect?: () => Promise<unknown>) {
  const clock = { ms: 0 };
  const rows: Array<[string, Record<string, unknown>]> = [];
  const dog = runQuietWorkerWatchdog({
    taskId: "W1-T18925", runId: "r", rootPid: () => undefined, provider: () => "claude", ...quietHistoryOptions(dir, history, collect),
    fallbackBoundMs: 3_600_000, quietFloorMs: FLOOR_MS, clock: clockFromMillisFn(() => clock.ms),
    ledger: (step, fields) => { rows.push([step, fields]); }, judge: async () => undefined, listProcesses: () => [],
  });
  clock.ms = FLOOR_MS + 1_000;
  const of = (step: string) => rows.filter(([name]) => name === step).map(([, fields]) => fields);
  return { dog, clock, bound: () => of(QUIET_BASIS_LEDGER_STEP)[0], judged: () => of(QUIET_JUDGED_LEDGER_STEP) };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A collection that says when it ran. */
function collection(): { collect: () => Promise<void>; ran: Promise<void> } {
  const { promise, resolve } = deferred();
  return { collect: async () => { fullCollection(); resolve(); }, ran: promise };
}

test("W1-T18925: a run child holds none of the quiet-history rows once its bound is derived", async (t) => {
  const dir = corpus(t);
  // The daemon has read the ledger before, so a child finds each rotated file's digest. Without this the first file a
  // process ever parses stays reachable: MEASURED, 1 of 5 files, and none once the digests exist.
  await watchedHistory().history(dir);
  const { history, held } = watchedHistory();
  const { collect, ran } = collection();
  const first = agent(dir, history, collect);
  await first.dog.tick();
  await ran;
  assert.equal(first.bound()?.history_rows, 9, "control: the bound was derived from the rows");
  assert.equal(await held(), 0);
});

test("W1-T18925: without a collection to run, as in the daemon, the rows stay for the next bound", async (t) => {
  const { history, held } = watchedHistory();
  const dir = corpus(t);
  await agent(dir, history).dog.tick();
  assert.equal(await held(), 9);
  const second = agent(dir, history);
  await second.dog.tick();
  assert.equal(second.bound()?.history_rotations_unseen, 0, "the next bound loads no rotation again");
});

test("W1-T18925: a second agent's bound, read again from the same rows, equals the first", async (t) => {
  const { history } = watchedHistory();
  const dir = corpus(t);
  const bounds = [];
  for (let spawn = 0; spawn < 2; spawn++) {
    const { collect, ran } = collection();
    const next = agent(dir, history, collect);
    await next.dog.tick();
    await ran;
    const { bound_ms, bound_source, samples, history_rows, history_rotations_unseen } = next.bound()!;
    assert.equal(history_rotations_unseen, 1, "each agent loads the rotated file itself");
    bounds.push({ bound_ms, bound_source, samples, history_rows });
  }
  assert.deepEqual(bounds[0], { bound_ms: 120_000, bound_source: "observed_quiet_gaps", samples: 3, history_rows: 9 });
  assert.deepEqual(bounds[1], bounds[0]);
});

test("W1-T18925: the second read is not taken for silence, and the watch does not wait for the collection", { timeout: 60_000 }, async (t) => {
  const { history } = watchedHistory();
  const dir = corpus(t);
  const { collect, ran } = collection();
  await agent(dir, history, collect).dog.tick();
  await ran;

  const reading = deferred();
  const go = deferred();
  const slow: QuietBoundHistory = Object.assign(async (stateDir: string) => {
    reading.resolve();
    await go.promise;
    return history(stateDir);
  }, { release: history.release });
  const second = agent(dir, slow, () => new Promise(() => {})); // a collection that never ends
  const tick = second.dog.tick();
  await reading.promise;
  // The read outlasts the bound, and the agent speaks while it runs.
  second.clock.ms += 200_000;
  second.dog.observer({ kind: "working", tsMs: second.clock.ms });
  go.resolve();
  await tick;
  assert.equal(second.bound()?.bound_ms, 120_000);
  assert.deepEqual(second.judged(), [], "an agent that spoke during the read is not inspected");

  second.clock.ms += FLOOR_MS + 120_000;
  await second.dog.tick();
  assert.equal(second.judged().length, 1, "control: real silence past the bound still is");
});

test("W1-T18925: a release that fails is named on stderr and the watch goes on", async (t) => {
  const { history } = watchedHistory();
  const said = deferred<string>();
  t.mock.method(console, "error", (line: string) => { said.resolve(line); });
  const only = agent(corpus(t), history, async () => { throw new Error("no collector"); });
  await only.dog.tick();
  assert.match(await said.promise, /history was not released: Error: no collector/);
  only.clock.ms += 120_000;
  await only.dog.tick();
  assert.equal(only.judged().length, 1);
});
