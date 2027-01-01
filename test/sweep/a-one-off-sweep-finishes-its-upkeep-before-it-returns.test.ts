/**
 * A one-off `rmd sweep` finishes its upkeep before it returns.
 *
 * THE DEFECT. A full pass runs its upkeep beside its walk. The daemon lives on, so the upkeep ends there. The one-off
 * command returned while its upkeep was still running, and the process exits next.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { sweepCommand } from "#src/cli/commands/sweep.js";
import { configPath } from "#src/lib/config.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { sweepCommandHost } from "#test/helpers/run-task-test.js";

test("a one-off sweep returns only after the upkeep its pass started has ended", { timeout: 60_000 }, async (t) => {
  const root = ownedFixtureDir(t, "one-off-upkeep").dir;
  const savedPath = process.env.PATH ?? "";
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env.PATH = savedPath;
  });
  t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  const configFile = configPath();
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify({ root, claudeBin: "/bin/true" }));
  process.env.PATH = `${ghShim([{ when: "", stdout: "[]" }], { parent: root }).dir}:${savedPath}`;

  const order: string[] = [];
  let lastRung!: () => void;
  const lastRungRan = new Promise<void>((resolve) => { lastRung = resolve; });
  const unexpected = () => assert.fail("there is no pull request to act on");
  const code = await sweepCommand({
    ...sweepCommandHost({ commandViews: () => [] }),
    buildSweepEffects: () => ({
      arm: unexpected, close: unexpected, dispatchFix: unexpected, escalate: unexpected,
      readOpenEscalations: () => [], reviewerCodeStaleThisPass: () => undefined,
      // The upkeep outlasts everything else the command does.
      pullFoldDebt: async () => {
        await lastRungRan;
        await delay(250);
        order.push("upkeep ended");
        return [];
      },
    }),
    sweepEscalationTriage: async () => {},
    runAutomaticBranchReapRung: async () => { lastRung(); },
  }, ["--repo", "one-off-fixture"]);
  order.push("command returned");

  assert.equal(code, 0);
  assert.deepEqual(order, ["upkeep ended", "command returned"]);
});
