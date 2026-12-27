import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { sweepCommand } from "#src/cli/commands/sweep.js";
import { configPath } from "#src/lib/config.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { sweepCommandHost } from "#test/helpers/run-task-test.js";

// The one-shot rmd sweep uses its open-PR list read start in list_age_ms.
test("W1-T16926 criterion 2: the one-shot rmd sweep uses its open-PR list read start for list_age_ms", async (t) => {
  const root = mkdtempSync(join(os.tmpdir(), "rmd-t16926-"));
  const savedPath = process.env.PATH ?? "";
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env.PATH = savedPath;
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  const configFile = configPath();
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify({ root, claudeBin: "/bin/true" }));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const shim = ghShim([{ when: "", stdout: "[]" }], { parent: root });
  process.env.PATH = `${shim.dir}:${savedPath}`;

  const listReadDurationMs = 4_000;
  const afterListDurationMs = 8_000;
  let now = Date.now();
  const openedAt = new Date(now).toISOString();
  const prNumber = 16926;
  t.mock.method(Date, "now", () => now);
  const host = sweepCommandHost({
    commandViews: (owner, repo) => {
      now += listReadDurationMs;
      return [{
        prNumber, prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        headSha: "a".repeat(40), lastActivityAt: openedAt, createdAt: openedAt,
        reviewState: "none", checksState: "pending", isDraft: true,
        unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
      }];
    },
  });
  const unexpectedAction = () => assert.fail("a draft PR should need no sweep action");
  assert.equal(await sweepCommand({
    ...host,
    buildEscalationTriageRuntime: (...args) => {
      now += 2_000;
      return host.buildEscalationTriageRuntime(...args);
    },
    sweepPostFixReverification: async () => {
      now += afterListDurationMs;
      return { results: [], total: 0, redriven: 0 };
    },
    buildSweepEffects: () => ({
      arm: unexpectedAction, close: unexpectedAction, dispatchFix: unexpectedAction, escalate: unexpectedAction,
      readOpenEscalations: () => [],
      reviewerCodeStaleThisPass: () => undefined,
    }),
    sweepEscalationTriage: async () => {},
    runAutomaticBranchReapRung: async () => {},
  }, ["--repo", "list-age-fixture"]), 0);

  const row = readLedgerLines(ledgerPath).find((line) => line.step === "sweep.disposed" && line.pr_number === prNumber);
  assert.ok(row, "the sweep wrote the draft PR's disposition");
  assert.equal(row.acted, false);
  assert.equal(row.list_age_ms, listReadDurationMs + afterListDurationMs);
});
