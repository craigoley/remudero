/**
 * W1-T12004 — A STATIC PREFLIGHT STAGE THAT IS NOT THE ONLY ONE RUNNING WAITS WHILE THE HOST'S CPU PRESSURE IS IN THE SHED
 * TIER, UNDER THE WAIT BOUND IT ALREADY HAS.
 *
 * Five static stages were admitted together by memory alone at a 1-minute load of 100 on 8 cores. The CPU tier is review
 * capacity's own (`cpuPressureTier`); every reading here is injected and every slot directory is the test's own.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";

import { cpuPressureTier } from "#src/lib/review-capacity.js";
import { admitStaticWork, readStaticCpuPressure, type StaticAdmission, type StaticCpuReading, type TestSlotOptions } from "#src/lib/test-slot.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 ** 2, PEAK = 3328 * MIB, HOST = "core", NS = "pid:[4026531836]", POLL = 1_000;
const SHED: StaticCpuReading = { tier: "shed", fullPct: 90, somePct: 95, weightShare: 0.27, lowPct: 15, shedLinePct: 84.35 };
const CALM: StaticCpuReading = { tier: "calm", fullPct: 5, somePct: 40, weightShare: 0.27, lowPct: 15, shedLinePct: 44.2 };
const HOLD: StaticCpuReading = { tier: "hold", fullPct: 60, somePct: 95, lowPct: 15 };

function fixture(t: TestContext) {
  const dir = makeTempDir("t12004-slots");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  const sleeps: number[] = [], rows: Record<string, unknown>[] = [];
  /** Another live static stage, already admitted and running. */
  const plant = (): void => {
    const at = new Date(now - 1_000).toISOString();
    writeFileSync(join(dir, `static-${randomUUID()}.json`), JSON.stringify({ pid: 424_242, host: HOST, bootId: "boot", pidNs: NS,
      startedAt: at, heartbeatAt: at, admittedAt: at, label: "preflight-author:static", memoryBytes: PEAK }), { mode: 0o644 });
  };
  const ask = (cpu: () => StaticCpuReading | undefined, extra: Partial<TestSlotOptions> = {}): StaticAdmission => {
    const admission = admitStaticWork("preflight-author:static", {
      dir, platform: "linux", memoryBytes: PEAK, memoryHeadroom: () => 64_000 * MIB, memoryTotal: () => 128_000 * MIB,
      waitBoundMs: 10 * POLL, pollMs: POLL, cpuPressure: cpu,
      clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() },
      sleep: (ms: number) => { sleeps.push(ms); now += ms; }, log: (line) => rows.push(JSON.parse(line) as Record<string, unknown>),
      hostname: () => HOST, bootId: () => "boot", pidNamespace: () => NS, isPidAlive: () => true, ...extra,
    });
    t.after(() => admission.release());
    return admission;
  };
  const row = (step: string): Record<string, unknown> | undefined => rows.find((r) => r.step === step);
  return { plant, ask, sleeps, row };
}

/** A scripted reading: each poll takes the next, the last repeats. */
const script = (...readings: (StaticCpuReading | undefined)[]): (() => StaticCpuReading | undefined) => {
  let i = 0;
  return () => readings[Math.min(i++, readings.length - 1)];
};

test("W1-T12004 criterion 1: with memory to spare beside another live static holder, a stage waits while the CPU is in the shed tier and is admitted on the first poll after it leaves", (t) => {
  const f = fixture(t);
  f.plant();
  const admission = f.ask(script(SHED, SHED, CALM));
  assert.equal(admission.outcome, "admitted", admission.note);
  assert.deepEqual(f.sleeps, [POLL, POLL], "two polls in the shed tier, admitted on the first one out of it");
  assert.match(admission.note, /static admission by memory/);
  assert.deepEqual(f.row("test_slot.static_waiting")?.heldBy, ["cpu"]);
  assert.equal(f.row("test_slot.static_waiting")?.cpuTier, "shed");
  assert.equal(f.row("test_slot.static_admitted")?.outcome, "admitted");
});

test("W1-T12004 criterion 1: the hold tier between the low line and the shed line does not hold a stage", (t) => {
  const f = fixture(t);
  f.plant();
  assert.equal(f.ask(() => HOLD).outcome, "admitted");
  assert.deepEqual(f.sleeps, []);
});

test("W1-T12004 criterion 1: the host reading is review capacity's cpuPressureTier over the same PSI file, weights record and policy row", (t) => {
  const dir = makeTempDir("t12004-state");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nowMs = 1_800_000_000_000, at = nowMs / 1000 - 30;
  writeFileSync(join(dir, "cpu-weights.json"), JSON.stringify({ self: "remudero-daemon", updated_at_s: at, previous_updated_at_s: at - 60,
    weights: { "remudero-serve": 303, "remudero-daemon": 223, "remudero-ops-daemon": 32 } }));
  const policy = parseYaml(readFileSync(join(REPO_ROOT, "plan/policy.yaml"), "utf8")) as { sweep: { reviewCapacity: { cpuPsiLowPct: { value: number } } } };
  const low = policy.sweep.reviewCapacity.cpuPsiLowPct.value;
  const share = 223 / (303 + 223 + 32);
  for (const some of [0, 20, 60, 95]) {
    for (const full of [0, 10, 16, 31, 50, 80, 99]) {
      const files: Record<string, string> = { "/proc/pressure/cpu": `some avg10=${some}.00 avg60=1.00 avg300=1.00 total=1\nfull avg10=${full}.00 avg60=1.00 avg300=1.00 total=1\n` };
      const read = (path: string): string => {
        if (path in files) return files[path]!;
        // No cgroup pressure file here: the host's /proc one is read, as review capacity falls back to it.
        if (path === "/sys/fs/cgroup/cpu.pressure") throw Object.assign(new Error(path), { code: "ENOENT" });
        return readFileSync(path, "utf8");
      };
      const reading = readStaticCpuPressure({ read, stateDir: () => dir, nowMs: () => nowMs });
      const review = cpuPressureTier({ cpuPsiFullAvg10Pct: full, cpuPsiSomeAvg10Pct: some, cpuWeightShare: share }, { cpuPsiLowPct: low });
      assert.equal(reading?.tier, review.tier, `full ${full}, some ${some}`);
      assert.equal(reading?.lowPct, low, "the low line is the policy's review row");
    }
  }
  const psi = "some avg10=99.00 avg60=1 avg300=1 total=1\nfull avg10=95.00 avg60=1 avg300=1 total=1\n";
  const shed = readStaticCpuPressure({ read: (path) => path.startsWith(dir) ? readFileSync(path, "utf8") : psi,
    stateDir: () => dir, nowMs: () => nowMs, lowPct: () => 15 });
  assert.equal(shed?.tier, "shed");
  assert.equal(shed?.weightShare, share);
});

test("W1-T12004 criterion 2: a stage with no other live holder is admitted at once whatever the CPU reading", (t) => {
  const f = fixture(t);
  const admission = f.ask(() => SHED);
  assert.equal(admission.outcome, "admitted", admission.note);
  assert.deepEqual(f.sleeps, []);
  assert.equal(f.row("test_slot.static_waiting"), undefined);
});

test("W1-T12004 criterion 2: a stage held by CPU for the existing wait bound runs anyway, and its note names the CPU reading", (t) => {
  const f = fixture(t);
  f.plant();
  const admission = f.ask(() => SHED);
  assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
  assert.equal(admission.executionAllowed, true);
  assert.equal(f.sleeps.reduce((sum, ms) => sum + ms, 0), 10 * POLL, "it waits the existing bound, no longer");
  assert.match(admission.note, /WAIT BOUND EXCEEDED .* CPU in the shed tier: PSI full 90% over the 84\.35% shed line .*; ran anyway$/);
  assert.deepEqual(f.row("test_slot.static_wait_bound_exceeded")?.heldBy, ["cpu"]);
  assert.equal(f.row("test_slot.static_wait_bound_exceeded")?.cpuPsiFullPct, 90);
});

test("W1-T12004 criterion 3: a host with no CPU pressure reading is judged on memory alone, and the waiting row names memory", (t) => {
  const spare = fixture(t);
  spare.plant();
  assert.equal(spare.ask(() => undefined).outcome, "admitted", "memory to spare and no CPU reading: admitted at once");
  assert.deepEqual(spare.sleeps, []);

  const short = fixture(t);
  short.plant();
  const admission = short.ask(() => undefined, { memoryHeadroom: () => 4_000 * MIB });
  assert.equal(admission.outcome, "wait_bound_exceeded");
  assert.match(admission.note, /headroom 4000 MiB < 6656 MiB beside preflight-author:static/);
  assert.doesNotMatch(admission.note, /CPU/);
  const waiting = short.row("test_slot.static_waiting");
  assert.deepEqual(waiting?.heldBy, ["memory"]);
  assert.equal(waiting?.cpuTier, undefined);
});

test("W1-T12004 criterion 3: the waiting row names memory and CPU when both hold the stage", (t) => {
  const f = fixture(t);
  f.plant();
  f.ask(() => SHED, { memoryHeadroom: () => 4_000 * MIB });
  assert.deepEqual(f.row("test_slot.static_waiting")?.heldBy, ["memory", "cpu"]);
});

test("W1-T12004 criterion 3: with no weights record, an unreadable PSI file or none at all, the default reading never sheds", (t) => {
  const pressure = "some avg10=99.00 avg60=1 avg300=1 total=1\nfull avg10=95.00 avg60=1 avg300=1 total=1\n";
  // The test HOME carries no config, so no state directory and no share: the tier holds, as review capacity's does.
  const unshared = readStaticCpuPressure({ read: (path) => { if (path === "/sys/fs/cgroup/cpu.pressure") return pressure; throw Object.assign(new Error(path), { code: "ENOENT" }); } });
  assert.equal(unshared?.tier, "hold");
  assert.equal(unshared?.weightShare, undefined);
  const dir = makeTempDir("t12004-torn");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "cpu-weights.json"), "{torn");
  assert.equal(readStaticCpuPressure({ read: (path) => path.endsWith("cpu-weights.json") ? readFileSync(path, "utf8") : pressure, stateDir: () => dir })?.tier, "hold");
  assert.equal(readStaticCpuPressure({ read: () => { throw Object.assign(new Error("no psi"), { code: "ENOENT" }); } }), undefined);
  const real = readStaticCpuPressure();
  assert.ok(real === undefined || real.tier !== "shed", `this host's own reading carries no share in a test HOME: ${JSON.stringify(real)}`);
});
