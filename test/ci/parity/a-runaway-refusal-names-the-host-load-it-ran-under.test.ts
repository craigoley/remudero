import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildPreflightSummary, FAST_GATE_CENSUS_BOUND_MS, runPreflightFast, type PreflightFastDeps } from "#src/lib/ci-parity.js";

const steps = ["small-census", "no-draft-pr-census", "catch-erasure-census"].map(job => ({
  job, script: job, reason: "fixture census", boundMs: FAST_GATE_CENSUS_BOUND_MS,
}));
const packageJsonText = JSON.stringify({ scripts: Object.fromEntries(steps.map(({ script }) => [script, "fixture"])) });
const clean = { status: 0, stdout: "", stderr: "" };

function run(againMs: number, deps: Pick<PreflightFastDeps, "readCgroupFile" | "readHostLoad"> = {}, onSpawn?: PreflightFastDeps["spawn"]) {
  const durations = [900, 1000, 5052, againMs, 1023];
  let time = 0;
  return runPreflightFast("/repo", {
    steps, packageJsonText, now: () => time,
    spawn: (...args) => {
      time += durations.shift()!;
      return onSpawn?.(...args) ?? clean;
    },
    ...deps,
  });
}

const cgroup = "/sys/fs/cgroup/fixture/run";

test("W1-T10252: a runaway refusal names the host load measured across its re-measure", () => {
  const calls: string[] = [];
  let sample = -1;
  const result = run(6383, {
    readHostLoad: () => {
      sample++;
      calls.push("load");
      return { load1: [8.4, 10][sample], cores: 4 };
    },
    readCgroupFile: path => {
      calls.push(path);
      if (path === "/proc/self/cgroup") return "0::/fixture/run\n";
      if (path === `${cgroup}/cpu.stat`) return `usage_usec 90000000\nnr_throttled ${[10, 13][sample]}\nthrottled_usec ${[6000000, 10200000][sample]}\n`;
      assert.equal(path, `${cgroup}/memory.events`);
      return `low 0\nhigh ${[40, 77][sample]}\n`;
    },
  }, (_file, args) => { calls.push(args.at(-1)!); return clean; });

  const step = result.steps[2];
  assert.match(step.detail, /under load 2\.10\/core → 2\.50\/core, cpu throttled 4\.2 s \(\+3 periods\), memory\.high \+37/);
  assert.match(step.detail, /first\/median 5\.05x, re-measure\/reference 6\.24x/);
  const sampleReads = ["load", "/proc/self/cgroup", `${cgroup}/cpu.stat`, `${cgroup}/memory.events`];
  assert.deepEqual(calls, ["small-census", "no-draft-pr-census", "catch-erasure-census", ...sampleReads,
    "catch-erasure-census", "no-draft-pr-census", ...sampleReads]);

  const summary = buildPreflightSummary({ steps: result.steps, headSha: "fixture", finishedAt: "2026-12-01T00:00:00Z", durationMs: 0, args: [] });
  const saved = JSON.parse(JSON.stringify(summary)) as typeof summary;
  assert.deepEqual(saved.steps.map(s => s.censusCrossing), [undefined, undefined, {
    entry: "catch-erasure-census", firstMs: 5052, medianMs: 1000, remeasureMs: 6383,
    reference: { entry: "no-draft-pr-census", elapsedMs: 1023 }, thresholdMs: 4000, confirmationThresholdMs: 4502,
    firstToMedian: 5052 / 1000, remeasureToReference: 6383 / 1023,
    load: { beforePerCore: 2.1, afterPerCore: 2.5 }, throttle: { nrThrottled: 3, throttledUsec: 4200000 },
    high: 37, verdict: "RUNAWAY",
  }]);
});

test("W1-T10252: an unreadable cgroup reading is named unavailable, not zero", () => {
  for (const unreadable of ["cpu.stat", "memory.events"]) {
    let sample = 0;
    const step = run(6383, {
      readHostLoad: () => { sample++; return { load1: 8, cores: 4 }; },
      readCgroupFile: path => {
        if (path === "/proc/self/cgroup") return "0::/fixture/run\n";
        if (path === `${cgroup}/${unreadable}` && sample === 2) throw new Error("permission denied");
        if (path === `${cgroup}/cpu.stat`) return "nr_throttled 10\nthrottled_usec 6000000\n";
        return "high 40\n";
      },
    }).steps[2];
    if (unreadable === "cpu.stat") {
      assert.match(step.detail, /cpu throttled unavailable \(unavailable periods\), memory\.high \+0/);
      assert.deepEqual(step.censusCrossing?.throttle, { nrThrottled: null, throttledUsec: null });
    } else {
      assert.match(step.detail, /cpu throttled 0 s \(\+0 periods\), memory\.high unavailable/);
      assert.equal(step.censusCrossing?.high, null);
    }
  }
});

test("W1-T10252: a loaded runaway is still refused", () => {
  for (const load1 of [0, 80]) {
    const result = run(4503, {
      readHostLoad: () => ({ load1, cores: 4 }),
      readCgroupFile: path => {
        if (path === "/proc/self/cgroup") return "0::/\n";
        return "nr_throttled 0\nthrottled_usec 0\nhigh 0\n";
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.steps[2].ok, false);
    assert.match(result.steps[2].detail, /RUNAWAY.*the re-measure over 4502ms.*would have PASSed/);
  }
});

test("a passing fast-gate re-measure keeps its host evidence at the confirmation threshold", () => {
  const result = run(4502, {
    readHostLoad: () => ({ load1: 12, cores: 4 }),
    readCgroupFile: path => {
      if (path === "/proc/self/cgroup") return "0::/\n";
      return "nr_throttled 3\nthrottled_usec 8000\nhigh 4\n";
    },
  });
  const step = result.steps[2];
  assert.equal(result.ok, true);
  assert.match(step.detail, /RE-MEASURED:.*within the 4502ms confirmation margin.*under load 3\.00\/core → 3\.00\/core/);
  assert.match(step.detail, /cpu throttled 0 s \(\+0 periods\), memory\.high \+0 \(first\/median 5\.05x, re-measure\/reference 4\.40x\)/);
  assert.equal(step.censusCrossing?.verdict, "RE-MEASURED");
});

test("a fast-gate crossing samples the real host and its cgroup files", () => {
  const step = run(6383).steps[2];
  const crossing = step.censusCrossing;
  assert.ok(crossing);
  if (process.platform !== "win32") {
    assert.equal(typeof crossing.load.beforePerCore, "number");
    assert.equal(typeof crossing.load.afterPerCore, "number");
  }
  if (process.platform !== "linux" || !existsSync("/proc/self/cgroup")) return;
  const membership = /^0::(\/[^\n]*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
  if (membership === undefined || membership.split("/").includes("..")) return;
  const cpu = join("/sys/fs/cgroup", membership, "cpu.stat");
  const memory = join("/sys/fs/cgroup", membership, "memory.events");
  if (existsSync(cpu) && /^throttled_usec \d+$/m.test(readFileSync(cpu, "utf8"))) {
    assert.equal(typeof crossing.throttle.throttledUsec, "number");
  }
  if (existsSync(memory) && /^high \d+$/m.test(readFileSync(memory, "utf8"))) {
    assert.equal(typeof crossing.high, "number");
  }
});

test("a failed census re-run retains its command failure and has no confirmation reference", () => {
  let calls = 0;
  const result = run(6383, {}, () => ++calls === 4 ? { status: 1, stdout: "", stderr: "census rejected" } : clean);
  const step = result.steps[2];
  assert.equal(calls, 4);
  assert.equal(result.ok, false);
  assert.match(step.detail, /census rejected.*on the re-measure/s);
  assert.equal(step.censusCrossing?.remeasureMs, 6383);
  assert.equal(step.censusCrossing?.reference, null);
  assert.equal(step.censusCrossing?.confirmationThresholdMs, null);
  assert.equal(step.censusCrossing?.verdict, "COMMAND FAILED");
});
