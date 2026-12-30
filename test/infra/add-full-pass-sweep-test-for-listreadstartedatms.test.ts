import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { sweepCommand } from "#src/cli/commands/sweep.js";
import { boardRefreshRollup } from "#src/lib/board-snapshot-cache.js";
import { configPath } from "#src/lib/config.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { sweepCommandHost } from "#test/helpers/run-task-test.js";

const prNumbers = [18781, 18782];
const listDurationMs = 4_000;
const reverificationDurationMs = 8_000;

async function runFullPass(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "t18781-sweep");
  t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  const savedPath = process.env.PATH;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });
  const configFile = configPath();
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify({ root, claudeBin: "/bin/true" }));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const shim = ghShim([
    { when: "--version", stdout: "gh version 2.80.0" },
    { when: "", stdout: "[]" },
  ], { parent: root });
  process.env.PATH = `${shim.dir}:${savedPath ?? ""}`;

  let now = Date.now();
  const openedAt = new Date(now).toISOString();
  t.mock.method(Date, "now", () => now);
  const host = sweepCommandHost({
    commandViews: (owner, repo) => {
      now += listDurationMs;
      return prNumbers.map((prNumber) => ({
        prNumber, prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        headSha: "a".repeat(40), lastActivityAt: openedAt, createdAt: openedAt,
        reviewState: "none", checksState: "pending", isDraft: true,
        unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
      }));
    },
  });
  const unexpectedAction = () => assert.fail("draft PRs should need no sweep action");
  let rollup: ReturnType<typeof boardRefreshRollup> | undefined;
  const exitCode = await sweepCommand({
    ...host,
    sweepPostFixReverification: async () => {
      now += reverificationDurationMs;
      return { results: [], total: 0, redriven: 0 };
    },
    buildSweepEffects: ({ log }) => {
      rollup = boardRefreshRollup(log);
      return {
        arm: unexpectedAction, close: unexpectedAction, dispatchFix: unexpectedAction, escalate: unexpectedAction,
        readOpenEscalations: () => [], reviewerCodeStaleThisPass: () => undefined,
      };
    },
    sweepEscalationTriage: async () => {},
    runAutomaticBranchReapRung: async () => {},
  }, ["--repo", "full-pass-list-age-fixture"]).finally(() => rollup?.flush());
  return { exitCode, ledgerPath };
}

test("W1-T18781 criterion 1: listReadStartedAtMs reaches sweep.disposed rows as a non-null list_age_ms", async (t) => {
  const { ledgerPath } = await runFullPass(t);
  const rows = readLedgerLines(ledgerPath).filter((row) => row.step === "sweep.disposed");
  assert.deepEqual(rows.map((row) => row.pr_number).sort(), prNumbers);
  for (const row of rows) {
    assert.equal(row.list_age_ms, listDurationMs + reverificationDurationMs, `PR #${row.pr_number}`);
  }
});

test("W1-T18781 criterion 3: sweep full pass still exits with code 0", async (t) => {
  const { exitCode } = await runFullPass(t);
  assert.equal(exitCode, 0);
});
