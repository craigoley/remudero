import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { RunResult } from "#src/lib/run-result.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { runWipeTestPair, WIPE_TEST_ARM_PR_CLOSED_STEP } from "#src/lib/wipe-test.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const NOW = new Date("2026-12-15T21:00:00.000Z");

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${prefix}`));
}

/** A self-target sandbox root: `selfRepo` equals the target, so no sandbox clone is prepared. */
function selfRoot(): { root: string; ledgerPath: string } {
  const root = tmp("wt-close-");
  mkdirSync(join(root, "plan"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  return { root, ledgerPath: join(root, "state", "ledger.ndjson") };
}

type ArmAnswer = Partial<RunResult> | Error;

function pairDeps(root: string, ledgerPath: string, answers: ArmAnswer[], gh?: (args: readonly string[]) => void) {
  let n = 0;
  return {
    owner: "craigoley",
    selfRepo: "remudero-sandbox",
    repoRoot: root,
    config: { root } as Config,
    ledgerPath,
    pairIndex: 0,
    runId: "WIPETEST-1",
    now: () => NOW,
    resolveMergedState: () => ({ merged: false }),
    ...(gh ? {
      execFileSyncFn: ((cmd: string, args: readonly string[]) => {
        assert.equal(cmd, `gh`, "the close runs gh");
        gh(args);
        return Buffer.from("");
      }) as never,
    } : {}),
    runTaskFn: (async (taskId: string) => {
      const answer = answers[n];
      n += 1;
      if (answer instanceof Error) throw answer;
      return { taskId, runId: `wt-sbx-7-${n}`, merged: false, costUsd: n, verdict: "blocked_ci", ...answer };
    }) as never,
  };
}

function closeRows(ledgerPath: string): Array<Record<string, unknown>> {
  return readLedgerLines(ledgerPath).filter((l) => l.step === WIPE_TEST_ARM_PR_CLOSED_STEP);
}

const SUBJECT = { id: "wt-sbx-7", files: ["src/a.ts"], selectedShards: ["a.yaml"] };
const PR1 = "https://github.com/craigoley/remudero-sandbox/pull/41";
const PR2 = "https://github.com/craigoley/remudero-sandbox/pull/42";

test("W1-T16999 criterion 1: a wipe-test pair closes each PR its arms opened, naming the pair, and keeps the branch", async () => {
  const { root, ledgerPath } = selfRoot();
  try {
    const calls: string[][] = [];
    const result = await runWipeTestPair(SUBJECT, "learnings",
      pairDeps(root, ledgerPath, [{ prUrl: PR1 }, { prUrl: PR2 }], (args) => calls.push([...args])));
    assert.equal(result.status, "measured");
    assert.deepEqual(calls.map((c) => c.slice(0, 4)), [
      ["pr", "close", PR1, "--comment"],
      ["pr", "close", PR2, "--comment"],
    ]);
    for (const c of calls) {
      assert.match(c[4]!, /WIPETEST-1/);
      assert.ok(!c.includes("--delete-branch"), "the branch must be kept");
    }
    assert.deepEqual(closeRows(ledgerPath).map((r) => [r.pr_url, r.arm_run_id, r.outcome, r.run_id, r.task_id]), [
      [PR1, "wt-sbx-7-1", "closed", "WIPETEST-1", "wt-sbx-7"],
      [PR2, "wt-sbx-7-2", "closed", "WIPETEST-1", "wt-sbx-7"],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16999 criterion 2: a merged arm and an arm with no PR are never closed", async () => {
  const { root, ledgerPath } = selfRoot();
  try {
    const calls: string[][] = [];
    await runWipeTestPair(SUBJECT, "learnings",
      pairDeps(root, ledgerPath, [{ prUrl: PR1, verdict: "merged", merged: true }, {}], (args) => calls.push([...args])));
    assert.deepEqual(calls, []);
    assert.deepEqual(closeRows(ledgerPath), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16999 criterion 3: a failed close is ledgered as failed, the next close still runs and the pair is still measured", async () => {
  const { root, ledgerPath } = selfRoot();
  try {
    const calls: string[] = [];
    const result = await runWipeTestPair(SUBJECT, "learnings",
      pairDeps(root, ledgerPath, [{ prUrl: PR1 }, { prUrl: PR2 }], (args) => {
        calls.push(args[2]!);
        if (args[2] === PR1) throw new Error("HTTP 502");
      }));
    assert.equal(result.status, "measured");
    assert.deepEqual(calls, [PR1, PR2]);
    const rows = closeRows(ledgerPath);
    assert.deepEqual(rows.map((r) => [r.pr_url, r.outcome]), [[PR1, "failed"], [PR2, "closed"]]);
    assert.match(String(rows[0]!.error), /HTTP 502/);
    assert.equal(rows[1]!.error, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16999 criterion 4: when the second arm throws, the first arm's PR is still closed", async () => {
  const { root, ledgerPath } = selfRoot();
  try {
    const calls: string[] = [];
    await assert.rejects(
      runWipeTestPair(SUBJECT, "learnings",
        pairDeps(root, ledgerPath, [{ prUrl: PR1 }, new Error("arm crashed")], (args) => calls.push(args[2]!))),
      /arm crashed/,
    );
    assert.deepEqual(calls, [PR1]);
    assert.deepEqual(closeRows(ledgerPath).map((r) => r.outcome), ["closed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16999 criterion 5: with no injected exec, the close runs the real gh on PATH", async () => {
  const { root, ledgerPath } = selfRoot();
  try {
    await withGhShim([], async (shim) => {
      const result = await runWipeTestPair(SUBJECT, "learnings", pairDeps(root, ledgerPath, [{ prUrl: PR1 }, {}]));
      assert.equal(result.status, "measured");
      const calls = shim.calls();
      assert.equal(calls.length, 1);
      assert.ok(calls[0]!.startsWith(`pr close ${PR1} --comment `), calls[0]);
    });
    assert.deepEqual(closeRows(ledgerPath).map((r) => r.outcome), ["closed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
