import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { SDK_WEEKLY_ONLY_REASON, sdkProbeSnapshot, type UsageSnapshot } from "#src/lib/headroom.js";
import { isFailureShapedStep } from "#src/lib/scout-gardener.js";
import { readUsageSnapshotAsync, readUsageSnapshotPreferSdk } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;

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
  const { snap, rows } = await readRows(() => ({ viaSdk: async (sink) => sdkProbeSnapshot(WEEKLY_ONLY_SDK, sink) }));

  assert.ok(snap, "the weekly windows are read");
  assert.deepEqual(rows.filter((row) => row.step === "usage.probe_failed"), [], "a handled reading is not a failed probe");
  const weekly = rows.filter((row) => row.step === "usage.weekly_only");
  assert.equal(weekly.length, 1, "the reading is still on the ledger");
  assert.equal(weekly[0]!.stage, "weekly-only");
  assert.equal(weekly[0]!.reason, SDK_WEEKLY_ONLY_REASON);
  assert.ok(weekly[0]!.shape, "with the shape that shows which window was missing");
  assert.equal(isFailureShapedStep("usage.weekly_only"), false, "the scout does not count the new step as a failure");
});

test("W1-T19098: the symptom is still recorded when its failure occurs", async () => {
  const unreadable = await readRows((config) => ({
    viaSdk: async (sink) => sdkProbeSnapshot({ ...WEEKLY_ONLY_SDK, rate_limits: null }, sink),
    viaCli: (sink) => readUsageSnapshotAsync(config, async () => "Total cost: $0.00\n", sink, 5_000),
  }));
  const unspawnable = await readRows((config) => ({
    viaSdk: async () => {
      throw new Error("transport refused");
    },
    viaCli: (sink) => readUsageSnapshotAsync(config, async () => {
      throw new Error("spawn ENOENT");
    }, sink, 5_000),
  }));

  const failedStages = (rows: Row[]) => rows.filter((row) => row.step === "usage.probe_failed").map((row) => row.stage);
  assert.equal(unreadable.snap, undefined);
  assert.deepEqual(failedStages(unreadable.rows), ["sdk", "parse"]);
  assert.equal(unspawnable.snap, undefined);
  assert.deepEqual(failedStages(unspawnable.rows), ["sdk", "spawn"]);
});
