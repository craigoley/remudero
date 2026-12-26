import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { SDK_WEEKLY_ONLY_REASON, headroomExhausted, sdkProbeSnapshot, type UsageSnapshot } from "#src/lib/headroom.js";
import { isFailureShapedStep } from "#src/lib/scout-gardener.js";
import { readUsageSnapshotAsync, readUsageSnapshotPreferSdk } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;

const WEEKLY_ONLY_CLI = "You are currently using your subscription\n\nCurrent week (all models): 40% used\n";

/** The host's SDK answer as its rows record it: a null five-hour window beside a readable weekly one. */
const WEEKLY_ONLY_SDK = {
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: { five_hour: null, seven_day: { utilization: 40, resets_at: "2026-12-28T05:00:00Z" } },
};

async function readRows(
  deps: (config: Config) => Parameters<typeof readUsageSnapshotPreferSdk>[1],
): Promise<{ snap: UsageSnapshot | undefined; rows: Row[] }> {
  const root = mkdtempSync(join(tmpdir(), "rmd-t19098-root-"));
  const home = mkdtempSync(join(tmpdir(), "rmd-t19098-home-"));
  const prior = process.env.HOME;
  process.env.HOME = home;
  try {
    const config: Config = { claudeBin: "claude-fake", root };
    const snap = await readUsageSnapshotPreferSdk(config, deps(config));
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as Row);
    return { snap, rows };
  } finally {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

test("W1-T19098: usage.probe_failed no longer recurs", async () => {
  const absent = { ...WEEKLY_ONLY_SDK, rate_limits: { seven_day: WEEKLY_ONLY_SDK.rate_limits.seven_day } };
  const noPercent = { ...WEEKLY_ONLY_SDK, rate_limits: { ...WEEKLY_ONLY_SDK.rate_limits, five_hour: { utilization: null } } };
  for (const answer of [WEEKLY_ONLY_SDK, absent, noPercent]) {
    const { snap, rows } = await readRows(() => ({
      viaSdk: async (sink) => sdkProbeSnapshot(answer, sink),
      viaCli: () => assert.fail("a read SDK answer needs no CLI fallback"),
    }));
    assert.deepEqual(snap?.weekly.map((w) => w.percentUsed), [40], "the weekly window is read");
    assert.deepEqual(rows.filter((row) => row.step === "usage.probe_failed"), [], "a handled reading is not a failed probe");
    const weekly = rows.filter((row) => row.step === "usage.weekly_only");
    assert.equal(weekly.length, 1, "the reading is still on the ledger");
    assert.equal(weekly[0]!.stage, "weekly-only");
    assert.equal(weekly[0]!.reason, SDK_WEEKLY_ONLY_REASON);
    assert.ok(weekly[0]!.shape, "with the shape that shows which window was missing");
  }
  assert.equal(isFailureShapedStep("usage.weekly_only"), false, "the scout does not count the new step as a failure");

  // The probe did not fail: the governor holds or dispatches on this reading.
  const governed = async (utilization: number) => {
    const { snap } = await readRows(() => ({
      viaSdk: async (sink) => sdkProbeSnapshot({ ...WEEKLY_ONLY_SDK, rate_limits: { five_hour: null, seven_day: { utilization } } }, sink),
      viaCli: () => assert.fail("a read SDK answer needs no CLI fallback"),
    }));
    assert.ok(snap);
    return headroomExhausted(snap)?.window;
  };
  assert.equal(await governed(99), "weekly (all models)", "a spent weekly window holds dispatch");
  assert.equal(await governed(40), undefined, "a weekly window with headroom does not");
});

test("W1-T19098: the symptom is still recorded when its failure occurs", async () => {
  const failedStages = (rows: Row[]) => rows.filter((row) => row.step === "usage.probe_failed").map((row) => row.stage);
  // Every SDK answer the governor cannot decide on is a failure, and none of them reads as weekly-only.
  const unusableAnswers = [
    { ...WEEKLY_ONLY_SDK, rate_limits_available: false },
    { ...WEEKLY_ONLY_SDK, rate_limits: null },
    { ...WEEKLY_ONLY_SDK, rate_limits: { five_hour: null, seven_day: null } },
    { ...WEEKLY_ONLY_SDK, rate_limits: { five_hour: null, seven_day: { utilization: null } } },
    { ...WEEKLY_ONLY_SDK, rate_limits: { five_hour: { utilization: 10 }, seven_day: null } },
  ];
  for (const answer of unusableAnswers) {
    const { snap, rows } = await readRows((config) => ({
      viaSdk: async (sink) => sdkProbeSnapshot(answer, sink),
      viaCli: (sink) => readUsageSnapshotAsync(config, async () => "Total cost: $0.00\n", sink, 5_000),
    }));
    assert.equal(snap, undefined, JSON.stringify(answer));
    assert.deepEqual(failedStages(rows), ["sdk", "parse"], JSON.stringify(answer));
    assert.equal(rows.some((row) => row.step === "usage.weekly_only"), false, JSON.stringify(answer));
  }
  const unspawnable = await readRows((config) => ({
    viaSdk: async () => {
      throw new Error("transport refused");
    },
    viaCli: (sink) => readUsageSnapshotAsync(config, async () => {
      throw new Error("spawn ENOENT");
    }, sink, 5_000),
  }));

  // The SDK read failed here. The CLI's weekly-only answer keeps the row W1-T12153 gave it.
  const degraded = await readRows((config) => ({
    viaSdk: async (sink) => sdkProbeSnapshot({ ...WEEKLY_ONLY_SDK, rate_limits: null }, sink),
    viaCli: (sink) => readUsageSnapshotAsync(config, async () => WEEKLY_ONLY_CLI, sink, 5_000),
  }));

  assert.equal(unspawnable.snap, undefined);
  assert.deepEqual(failedStages(unspawnable.rows), ["sdk", "spawn"]);
  assert.ok(degraded.snap, "the CLI's weekly windows are read");
  assert.deepEqual(failedStages(degraded.rows), ["sdk", "weekly-only"]);
});
