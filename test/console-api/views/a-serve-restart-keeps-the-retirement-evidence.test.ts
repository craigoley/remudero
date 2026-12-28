// W1-T19751: serve is replaced several times a day. Each new serve promotes its views again and may follow a quiet part of an
// hour, so a report that began its 7 days again at every start, or saw a gap there, could never answer met.
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecords, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { createRouteReadRollup, ROUTE_READS_STEP, type RouteReadsRow } from "#src/lib/route-read-rollup.js";
import { startViewRetirementGate, VIEW_RETIREMENTS, VIEW_RETIREMENT_EVIDENCE_FILE, VIEW_RETIREMENT_GATE_STEP, type ViewRetirementReport } from "#src/lib/view-retirement-gate.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const views = [...new Set(VIEW_RETIREMENTS.flatMap((r) => [...r.views]))];

/** Serves that follow one another over one state directory, each with its own route-read rollup and gate, as in production. */
function host(t: TestContext) {
  const fixture = readModelFixtureDir(t, "retirement-restarts");
  let now = Math.floor(Date.now() / DAY) * DAY - 12 * DAY;
  const clock = clockFromMillisFn(() => now);
  const ledger = writeLedger([{ ts: clock.iso(), step: "read_model.switch", target: "now", mode: "auto" }], { dir: fixture.dir });
  const row = (step: string, extra: Record<string, unknown>): void => appendLedger(ledger.path, { ts: clock.iso(), run_id: "serve", task_id: "SERVE", step, ...extra });
  const reads: Array<string | undefined> = [];
  let failing = false;
  const readLedger = (async (dir: string, options: Parameters<typeof readLedgerUnionRecords>[1]) => {
    reads.push(options?.sinceTs);
    if (failing) options?.onUnreadArchive?.(join(dir, "ledger.gone.ndjson.gz"), "gone");
    return readLedgerUnionRecords(dir, options);
  }) as typeof readLedgerUnionRecords;
  const serve = async (opts: { promoteAfter?: number; promote?: readonly string[] } = {}) => {
    const rollup = createRouteReadRollup({ stateDir: fixture.dir, clock, write: (r) => row(ROUTE_READS_STEP, { ...r }) });
    const stopReads = rollup.start();
    const gate = startViewRetirementGate({ ledgerPath: ledger.path, routeReadsDir: fixture.dir, routeReads: rollup, clock, modeOf: () => "serve", every: () => () => {}, readLedger });
    fixture.onClose(gate.stop);
    await gate.ready;
    now += opts.promoteAfter ?? MINUTE;
    for (const view of opts.promote ?? views) row("view.auto_promoted", { view });
    return {
      gate,
      run: (ms: number, read = false): void => {
        for (let left = ms; left > 0; left -= 10 * MINUTE) {
          now += Math.min(left, 10 * MINUTE);
          rollup.tick();
        }
        if (read) for (const view of views) rollup.count(`/v1/views/${view}`, "console");
      },
      stop: (): void => { stopReads(); gate.stop(); },
      crash: (): void => gate.stop(),
    };
  };
  const answers = (): string[] => {
    const all = readLedgerUnionRecordsSync(fixture.dir, { step: VIEW_RETIREMENT_GATE_STEP }).rows as unknown as ViewRetirementReport[];
    return VIEW_RETIREMENTS.map((r) => all.findLast((report) => report.retirement_task === r.task)!.answer);
  };
  const windows = (): Array<[string, string]> => (readLedgerUnionRecordsSync(fixture.dir, { step: ROUTE_READS_STEP }).rows as unknown as RouteReadsRow[])
    .map((r): [string, string] => [r.window_start, r.window_end]).sort(([a], [b]) => a.localeCompare(b));
  return { ...fixture, ledger, reads, serve, answers, windows, row, advance: (ms: number) => { now += ms; }, fail: (on: boolean) => { failing = on; }, clock,
    evidence: join(fixture.dir, VIEW_RETIREMENT_EVIDENCE_FILE) };
}

/** Eight days of one serve after another, each stopped cleanly after a quiet two and a half hours. */
async function eightDays(h: ReturnType<typeof host>) {
  let current = await h.serve();
  for (let n = 0; n < 75; n++) {
    current.run(2.5 * HOUR, n % 10 === 0);
    h.advance(MINUTE);
    current.stop();
    h.advance(2 * MINUTE);
    current = await h.serve();
  }
  current.run(HOUR, true);
  await current.gate.tick();
  return current;
}
const every = (answer: string): string[] => VIEW_RETIREMENTS.map(() => answer);

test("W1-T19751 criterion 1: a view promoted again after each restart keeps the time it was first served", async (t) => {
  const h = host(t);
  await eightDays(h);
  assert.deepEqual(h.answers(), every("met"));
});

test("W1-T19751 criterion 2: a clean stop in a quiet hour, or across the end of one, leaves no gap in the route-read hours", async (t) => {
  const h = host(t);
  await eightDays(h);
  const windows = h.windows();
  assert.ok(windows.length > 180, `fixture: ${windows.length} rows`);
  let through = windows[0]![1];
  for (const [from, to] of windows) {
    assert.ok(from <= through, `a gap from ${through} to ${from}`);
    if (to > through) through = to;
  }
});

test("W1-T19751 criterion 3: after the first report only the newer ledger is read, and a failed source is read again", async (t) => {
  const h = host(t);
  const current = await eightDays(h);
  assert.equal(h.reads[0], undefined, "the first report reads the whole ledger");
  assert.ok(h.reads.slice(1).every((since) => since !== undefined), "each later one, in a new serve too, reads from a time on");
  const before = JSON.parse(readFileSync(h.evidence, "utf8")).readThrough;
  h.fail(true);
  current.run(HOUR);
  await current.gate.tick();
  assert.deepEqual(h.answers(), every("unknown"));
  assert.equal(JSON.parse(readFileSync(h.evidence, "utf8")).readThrough, before, "a failed read moves nothing");
  const failedFrom = h.reads.at(-1);
  h.fail(false);
  current.run(HOUR);
  await current.gate.tick();
  assert.equal(h.reads.at(-1), failedFrom, "the next report starts at the same place");
  assert.deepEqual(h.answers(), every("met"));

  writeFileSync(h.ledger.path, `${readFileSync(h.ledger.path, "utf8")}{"ts":"${h.clock.iso()}","step":"half a r`);
  await current.gate.tick();
  assert.deepEqual(h.answers(), every("met"), "a last row still being written is not damaged evidence");
  renameSync(h.evidence, `${h.evidence}.gone`);
  const next = await h.serve();
  assert.equal(h.reads.at(-1), undefined, "without the kept evidence the whole ledger is read");
  next.stop();
  assert.ok(existsSync(h.evidence));
});

test("W1-T19751 criterion 4: a demotion, a switch, a late promotion or a dark serve starts the days again", async (t) => {
  const cases: Record<string, (h: ReturnType<typeof host>, last: Awaited<ReturnType<typeof eightDays>>) => Promise<Awaited<ReturnType<typeof eightDays>>>> = {
    demoted: async (h, last) => {
      for (const view of views) h.row("view.auto_demoted", { view });
      h.advance(MINUTE);
      for (const view of views) h.row("view.auto_promoted", { view });
      return last;
    },
    "switched off and on": async (h, last) => {
      for (const view of views) h.row("read_model.switch", { target: view, mode: "off" });
      h.advance(MINUTE);
      for (const view of views) h.row("view.auto_promoted", { view });
      return last;
    },
    "promoted late": async (h, last) => { last.stop(); h.advance(MINUTE); return h.serve({ promoteAfter: 3 * HOUR }); },
    "one serve never promoted": async (h, last) => {
      last.stop();
      const dark = await h.serve({ promote: [] });
      dark.run(3 * HOUR);
      dark.stop();
      return h.serve();
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const h = host(t);
    const last = await eightDays(h);
    assert.deepEqual(h.answers(), every("met"), `fixture: ${name}`);
    const after = await change(h, last);
    after.run(HOUR, true);
    await after.gate.tick();
    assert.ok(h.answers().every((answer) => answer !== "met"), name);
  }
});

test("W1-T19751 criterion 4: a serve that crashed leaves its hours as a gap, which no later clean restart closes", async (t) => {
  const h = host(t);
  const last = await eightDays(h);
  last.stop();
  const crashed = await h.serve();
  crashed.run(20 * MINUTE);
  crashed.crash();
  h.advance(MINUTE);
  const next = await h.serve();
  next.run(HOUR, true);
  await next.gate.tick();
  assert.deepEqual(h.answers(), every("unknown"));
  next.stop();
  const later = await h.serve();
  later.run(HOUR, true);
  await later.gate.tick();
  assert.deepEqual(h.answers(), every("unknown"));
});
