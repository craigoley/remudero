import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { createServeDemand, SERVE_DEMAND_WINDOW_MS } from "#src/lib/serve-demand.js";
import { heldViewKeys, runSwapProbe, type SwapProbeOptions, type SwapProbeRow } from "#src/lib/serve-swap-probe.js";
import { withTempDir } from "#src/lib/tmp.js";
import { buildReadModelViewRoutes, viewEtag, type ViewBodyEntry } from "#src/lib/views.js";

function probeRig(root: string) {
  const ledgerPath = join(root, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  let now = 0;
  const clock = clockFromMillisFn(() => now);
  const demand = createServeDemand({ ledgerPath, routes: [], clock });
  const jobs = new Map<() => void, number>();
  const schedule: NonNullable<SwapProbeOptions["schedule"]> = (run, ms) => {
    jobs.set(run, ms);
    return () => { jobs.delete(run); };
  };
  const bodies = new Map<string, ViewBodyEntry>();
  const put = (view: string, key: string, state: "fresh" | "stale") => {
    const at = clock.iso();
    const data = {};
    bodies.set(view, {
      view, key, version: 1, generation: 1, etag: viewEtag(view, 1, false, data),
      body: { view, version: 1, generatedAt: at, asOf: at, stale: false, sources: [{ name: "ledger", state, asOf: at }], data },
    });
  };
  let reader: SwapProbeOptions["reader"];
  const names = ["ready", "held", "warming", "keyed"];
  buildReadModelViewRoutes({
    legacy: [], readModelViews: names, servedByDefault: names, clock,
    requiredParams: { held: ["instance"], keyed: ["id"] },
    readModel: {
      switches: () => ({ views: {} }),
      body: (view, key) => {
        const entry = bodies.get(view);
        return entry?.key === key ? entry : undefined;
      },
      judge: (sources) => [...sources],
    },
    onProbeReader: (got) => { reader = got; },
    onAnswer: (view, status, code, stale, source) => demand.recordView(view, status, code, stale, undefined, source),
  });
  const opts: SwapProbeOptions = { reader, heldKeys: (view) => heldViewKeys(bodies, view), ledgerPath, seen: new Set(), settle: {}, schedule, clock };
  const rows = () => readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return {
    put, jobs,
    probe: (generation: number) => runSwapProbe({ trigger: "handoff", generation, sha: `sha-${generation}` }, opts),
    rounds: (): SwapProbeRow[] => rows().filter((row) => row.step === "serve.swap_probe"),
    flushDemand: () => {
      now += SERVE_DEMAND_WINDOW_MS;
      demand.flush();
      return rows().filter((row) => row.step === "serve.demand");
    },
    async advance(ms: number) {
      assert.deepEqual([...jobs.values()], [ms]);
      const run = [...jobs.keys()][0]!;
      jobs.delete(run);
      now += ms;
      run();
      await setImmediate();
    },
  };
}

test("W1-T13885 criterion 1: only unsettled views are re-read until all answer 200 fresh", async () => {
  await withTempDir("swap-probe-recovers", async (root) => {
    const rig = probeRig(root);
    rig.put("ready", "", "fresh");
    rig.put("held", "instance=core", "stale");
    await rig.probe(1);
    assert.equal(rig.rounds().length, 1);
    assert.equal(rig.rounds()[0]?.round, undefined);

    await rig.advance(15_000);
    rig.put("held", "instance=core", "fresh");
    await rig.advance(60_000);
    rig.put("warming", "", "fresh");
    await rig.advance(240_000);

    const [, first, second, last] = rig.rounds();
    assert.deepEqual([first, second, last].map((row) => ({
      round: row?.round, sinceSwapMs: row?.sinceSwapMs, settled: row?.settled, views: row?.views,
    })), [
      { round: 1, sinceSwapMs: 15_000, settled: undefined, views: {
        held: { key: "instance=core", status: 200, code: "ok", stale: true },
        warming: { key: "", status: 404, code: "view_not_ready", stale: false },
      } },
      { round: 2, sinceSwapMs: 75_000, settled: undefined, views: {
        held: { key: "instance=core", status: 200, code: "ok", stale: false },
        warming: { key: "", status: 404, code: "view_not_ready", stale: false },
      } },
      { round: 3, sinceSwapMs: 315_000, settled: true, views: {
        warming: { key: "", status: 200, code: "ok", stale: false },
      } },
    ]);
    assert.deepEqual([last?.trigger, last?.generation, last?.sha], ["handoff", 1, "sha-1"]);
    assert.equal(rig.jobs.size, 0);
    const demand = rig.flushDemand();
    assert.deepEqual(demand.map((row) => row.views), [undefined, undefined]);
    assert.deepEqual(demand.map((row) => row.views_probe), [
      {
        ready: { n: 1, stale: 0, codes: { "200 ok": 1 } },
        held: { n: 3, stale: 2, codes: { "200 ok": 3 } },
        warming: { n: 3, stale: 0, codes: { "404 view_not_ready": 3 } },
      },
      { warming: { n: 1, stale: 0, codes: { "200 ok": 1 } } },
    ]);
  });
});

test("W1-T13885 criterion 2: rounds are bounded, skipped for fresh views, and cancelled by a newer probe", async () => {
  await withTempDir("swap-probe-bounded", async (root) => {
    const rig = probeRig(root);
    rig.put("ready", "", "fresh");
    rig.put("warming", "", "fresh");
    rig.put("held", "instance=core", "stale");
    await rig.probe(1);
    assert.deepEqual([...rig.jobs.values()], [15_000]);
    await rig.probe(1);
    assert.deepEqual([...rig.jobs.values()], [15_000], "a duplicate request leaves the pending round intact");

    rig.put("held", "instance=core", "fresh");
    await rig.probe(2);
    assert.equal(rig.jobs.size, 0);
    assert.deepEqual(rig.rounds().map((row) => row.generation), [1, 2]);

    rig.put("held", "instance=core", "stale");
    await rig.probe(3);
    await rig.advance(15_000);
    await rig.advance(60_000);
    await rig.advance(240_000);
    assert.equal(rig.jobs.size, 0);
    const bounded = rig.rounds().filter((row) => row.generation === 3);
    assert.deepEqual(bounded.map((row) => row.round), [undefined, 1, 2, 3]);
    assert.equal(bounded.at(-1)?.settled, false);

    await rig.probe(4);
    rig.put("held", "instance=core", "fresh");
    await rig.advance(15_000);
    assert.equal(rig.rounds().at(-1)?.settled, true);
    assert.equal(rig.jobs.size, 0);
  });
});

test("W1-T13885 coverage: probe exits without a reader or served views and reports scheduler failures", async () => {
  await withTempDir("swap-probe-empty", async (root) => {
    const ledgerPath = join(root, "empty.ndjson");
    writeFileSync(ledgerPath, "");
    const settle: { cancel?: () => void } = {};
    const base: SwapProbeOptions = { reader: undefined, heldKeys: () => [], ledgerPath, seen: new Set(), settle };
    assert.equal(await runSwapProbe({ trigger: "handoff", generation: 1, sha: "a" }, base), undefined);
    assert.equal(settle.cancel, undefined);

    const noViews: SwapProbeOptions = {
      ...base,
      reader: { names: [], mode: () => "serve", requiredParams: () => [], read: async () => ({ status: 200, code: "ok", stale: false }) },
      seen: new Set(),
    };
    assert.equal(await runSwapProbe({ trigger: "handoff", generation: 2, sha: "b" }, noViews), undefined);
    assert.equal(noViews.settle?.cancel, undefined);

    const reports: unknown[] = [];
    const failingSchedule: SwapProbeOptions = {
      ...base,
      reader: { names: ["broken"], mode: () => "serve", requiredParams: () => [], read: async () => ({ status: 503, code: "warming", stale: false }) },
      seen: new Set(),
      schedule: () => { throw new Error("timer unavailable"); },
      log: (_step, extra) => { reports.push(extra); },
    };
    const row = await runSwapProbe({ trigger: "handoff", generation: 3, sha: "c" }, failingSchedule);
    assert.equal(row?.views.broken?.status, 503);
    assert.match(String((reports[0] as { reason: string }).reason), /timer unavailable/);
  });
});

test("W1-T13885 coverage: the default unref timer runs a settle round", async () => {
  await withTempDir("swap-probe-default-timer", async (root) => {
    const ledgerPath = join(root, "timer.ndjson");
    writeFileSync(ledgerPath, "");
    const reader = { names: ["view"], mode: () => "serve" as const, requiredParams: () => [], read: async () => ({ status: 503, code: "warming", stale: false }) };
    const opts: SwapProbeOptions = {
      reader, heldKeys: () => [], ledgerPath, seen: new Set(), settle: {}, timeoutMs: 100,
      log: () => undefined,
    };
    await runSwapProbe({ trigger: "handoff", generation: 1, sha: "timer" }, opts);
    await new Promise((resolve) => setTimeout(resolve, 15_100));
    const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SwapProbeRow);
    assert.equal(rows.length, 2);
    assert.equal(rows[1]?.round, 1);
    assert.equal(rows[1]?.views.view?.status, 503);
    opts.settle?.cancel?.();
  });
});

test("W1-T13885 coverage: rejected follow-up work is reported and clears cancellation", async () => {
  await withTempDir("swap-probe-followup-error", async (root) => {
    const ledgerPath = join(root, "error.ndjson");
    writeFileSync(ledgerPath, "");
    let run: (() => void) | undefined;
    let calls = 0;
    const reports: unknown[] = [];
    const settle: { cancel?: () => void } = {};
    const opts: SwapProbeOptions = {
      reader: { names: ["view"], mode: () => "serve", requiredParams: () => [], read: async () => ({ status: 503, code: "warming", stale: false }) },
      heldKeys: () => [], ledgerPath, seen: new Set(), settle,
      schedule: (callback) => { run = callback; return () => undefined; },
      clock: {
        now: () => { calls += 1; if (calls === 5) throw new Error("clock failed after follow-up"); return calls; },
        date: () => new Date(0),
        iso: () => "",
      },
      log: (_step, extra) => { reports.push(extra); },
    };
    await runSwapProbe({ trigger: "handoff", generation: 1, sha: "error" }, opts);
    run?.();
    await setImmediate();
    assert.equal(settle.cancel, undefined);
    assert.match(String((reports[0] as { reason: string }).reason), /clock failed after follow-up/);
  });
});
