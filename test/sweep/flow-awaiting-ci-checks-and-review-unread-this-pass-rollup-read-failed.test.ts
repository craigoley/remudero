import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { GhPaceFloorStandDownError } from "#src/lib/github-transport.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildRereadPrAtAct } from "#src/run-task.js";

const NOW = Date.now();
const HEAD = "7481c5d0a1b2c3d4e5f60718293a4b5c6d7e8f90";

function view(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headRefName: `run-W1-T${prNumber}-1794841008000`, headSha: HEAD, reviewState: "none", checksState: "none",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(NOW - 60_000).toISOString(), ...over,
  };
}
const unread = (prNumber: number) => view(prNumber, { rollupUnreadable: true });

/** The production re-reader over a faked GitHub: the single-PR read and its check rollup answer. */
function productionReread(ledgerPath: string, check: { status: string; conclusion: string | null }) {
  return buildRereadPrAtAct("o", "r", ledgerPath, {
    views: { requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [], readMainPlan: () => ({ tasks: [], byId: new Map() }) },
    fetchAsync: async (args) => {
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (path.includes("/check-runs?")) return { check_runs: [{ name: "ci-gate", ...check, started_at: new Date(NOW - 60_000).toISOString() }] };
      if (path.endsWith("/status")) return { statuses: [] };
      if (/\/pulls\/\d+$/.test(path)) {
        const number = Number(path.split("/").at(-1));
        return { number, html_url: `https://github.com/o/r/pull/${number}`, state: "open", draft: false, title: "t",
          body: `Remudero-Task: W1-T${number}`, updated_at: new Date(NOW - 60_000).toISOString(),
          created_at: new Date(NOW - 120_000).toISOString(), mergeable: true, mergeable_state: "clean",
          head: { ref: `run-W1-T${number}-1794841008000`, sha: HEAD }, base: { ref: "main" } };
      }
      return path.includes("/files") ? [] : {};
    },
  });
}

async function sweep(prs: OpenPrView[], reread: (ledgerPath: string) => SweepDeps["rereadPrAtAct"], over: Partial<SweepDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t13329-`));
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const rows: Record<string, unknown>[] = [];
  const calls = { arm: [] as number[], fix: [] as number[], escalate: [] as number[] };
  try {
    await runSweep(prs, {
      ledgerPath, runId: "SWEEP-W1-T13329", now: () => NOW,
      readLedger: () => [...rows], appendLine: (_path, row) => { rows.push(row); },
      arm: (pr) => { calls.arm.push(pr.prNumber); }, close: () => {},
      dispatchFix: (pr) => { calls.fix.push(pr.prNumber); }, escalate: (pr) => { calls.escalate.push(pr.prNumber); },
      rereadPrAtAct: reread(ledgerPath), ...over,
    }, DEFAULT_SWEEP_POLICY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const disposed = (prNumber: number) => rows.findLast((r) => r.step === "sweep.disposed" && r.pr_number === prNumber);
  return { rows, calls, disposed };
}

test("W1-T13329: flow-awaiting-ci-checks-and-review-unread-this-pass-rollup-read-failed clears without a person", async () => {
  const run = await sweep([unread(101)], (path) => productionReread(path, { status: "in_progress", conclusion: null }));
  const row = run.disposed(101);
  assert.equal(row?.rollup_reread, true, "the sweep read the rollup again in the same pass");
  assert.equal(row?.rollup_unreadable, undefined);
  assert.doesNotMatch(String(row?.reason), /rollup read failed/);
  assert.match(String(row?.reason), /^checks pending/, "the PR is disposed on the checks the re-read returned");
  assert.deepEqual(run.calls.escalate, []);
});

test("W1-T13329: flow-awaiting-ci-checks-and-review-unread-this-pass-rollup-read-failed leaves other blockers held", async () => {
  const asked: number[] = [];
  const run = await sweep(
    [unread(201), view(202, { checksState: "pending", checksPendingSince: new Date(NOW - 60_000).toISOString() }), unread(203), unread(204)],
    () => async (pr) => {
      asked.push(pr.prNumber);
      if (pr.prNumber === 201) throw new Error("HTTP 502: rollup read failed");
      if (pr.prNumber === 203) return undefined;
      return view(204, { checksState: "green", reviewState: "success", mergeState: "dirty" });
    },
  );
  assert.deepEqual(asked, [201, 203, 204], "only an unread PR is re-read, once; one failed read does not end the others");
  assert.equal(run.disposed(201)?.rollup_unreadable, true);
  assert.equal(run.disposed(201)?.blocker, "awaiting-ci");
  assert.match(String(run.disposed(201)?.rollup_reread_error), /HTTP 502/);
  assert.match(String(run.disposed(202)?.reason), /^checks pending/);
  assert.equal(run.disposed(202)?.rollup_reread, undefined);
  assert.match(String(run.disposed(203)?.rollup_reread_error), /no longer open/);
  assert.equal(run.disposed(203)?.rollup_unreadable, true);
  assert.equal(run.disposed(204)?.rollup_reread, true);
  assert.equal(run.disposed(204)?.blocker, "conflict", "a re-read that shows another blocker holds the PR under it");
  assert.deepEqual(run.calls.arm, []);
});

test("W1-T13329: a re-read that is still unread keeps the PR waiting", async () => {
  const run = await sweep([unread(301)], () => async (pr) => pr);
  assert.equal(run.disposed(301)?.disposition, "wait");
  assert.equal(run.disposed(301)?.rollup_unreadable, true);
  assert.equal(run.disposed(301)?.rollup_reread, undefined);
});

test("W1-T13329: a rate-limit refusal ends this pass's re-reads", async () => {
  const asked: number[] = [];
  const run = await sweep([unread(401), unread(402)], () => async (pr) => {
    asked.push(pr.prNumber);
    throw new GhPaceFloorStandDownError({ resource: "core", remaining: 0, limit: 5000 });
  });
  assert.deepEqual(asked, [401]);
  assert.equal(run.disposed(402)?.rollup_unreadable, true);
  assert.equal(run.disposed(402)?.disposition, "wait");
});

test("W1-T13329: a dry run and a decided restart re-read nothing", async () => {
  const asked: number[] = [];
  const reread = () => async (pr: OpenPrView) => { asked.push(pr.prNumber); return pr; };
  await sweep([unread(501)], reread, { dryRun: true });
  await sweep([unread(502)], reread, { continueReviewAdmissions: { restartDecided: () => true } as SweepDeps["continueReviewAdmissions"] });
  assert.deepEqual(asked, []);
});
