import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildRereadPrAtAct } from "#test/helpers/run-task-test.js";

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const HEAD = "a".repeat(40);
function pending(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 101, prUrl: "https://github.com/o/r/pull/101", headSha: HEAD,
    headRefName: "run-W1-T13594-1796550021362", taskId: "W1-T13594",
    checksState: "pending", checksPendingSince: ago(10), reviewState: "success",
    lastActivityAt: ago(10), createdAt: ago(20), autoMergeArmed: false,
    priorStrikes: 0, unmetCriteria: [], ...over,
  };
}

async function sweep(prs: OpenPrView[], read: (path: string) => SweepDeps["rereadPrAtAct"], over: Partial<SweepDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t13594-`));
  const rows: Record<string, unknown>[] = [];
  const armed: number[] = [];
  try {
    await runSweep(prs, {
      ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-W1-T13594", now: () => NOW,
      readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
      arm: (pr) => { armed.push(pr.prNumber); }, close: () => {},
      dispatchFix: () => assert.fail("no fix should be dispatched"),
      escalate: () => assert.fail("no escalation should be opened"),
      rereadPrAtAct: read(join(dir, "ledger.ndjson")), ...over,
    }, DEFAULT_SWEEP_POLICY);
    return { rows, armed, disposed: (number = 101) => rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === number) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("W1-T13594: flow-awaiting-ci-checks-pending-10m-60m-ceiling clears without a person", async () => {
  const initial = pending();
  assert.match(deriveDisposition(initial, DEFAULT_SWEEP_POLICY, NOW).reason, /^checks pending 10m \(< 60m ceiling\)/);
  const endpoints: string[] = [];
  const run = await sweep([initial], path => buildRereadPrAtAct("o", "r", path, {
    views: { requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [], readMainPlan: () => ({ tasks: [], byId: new Map() }) },
    fetchAsync: async args => {
      const endpoint = args.find(arg => arg.startsWith("repos/")) ?? "";
      endpoints.push(endpoint);
      if (endpoint.includes("/check-runs?")) return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success", started_at: ago(10) }] };
      if (endpoint.endsWith("/status")) return { statuses: [{ context: "remudero-review", state: "success", updated_at: ago(1) }] };
      if (endpoint.endsWith("/pulls/101")) return {
        number: 101, html_url: initial.prUrl, state: "open", draft: false, title: "fix(sweep): refresh ci",
        body: "Remudero-Task: W1-T13594", updated_at: ago(1), created_at: ago(20),
        mergeable: true, mergeable_state: "clean", head: { ref: initial.headRefName, sha: HEAD }, base: { ref: "main" },
      };
      return endpoint.includes("/files") ? [] : {};
    },
  }));
  assert.ok(endpoints.some(path => path.includes("/check-runs?")), "the production re-reader fetched the live checks");
  assert.equal(run.disposed()?.ci_pending_reread, true);
  assert.equal(run.disposed()?.disposition, "post-review");
  assert.equal(run.disposed()?.blocker, "awaiting-review");
  assert.deepEqual(run.armed, [], "the live view still requires a review before merge");
});

test("W1-T13594: flow-awaiting-ci-checks-pending-10m-60m-ceiling leaves other blockers held", async () => {
  const prs = [pending({ prNumber: 201, isDraft: true }), pending({ prNumber: 202, mergeState: "dirty" }),
    pending({ prNumber: 203, checksPendingSince: ago(1) })];
  const run = await sweep(prs, () => async () => assert.fail("another blocker must not be refreshed"));
  for (const pr of prs) {
    const expected = deriveDisposition(pr, DEFAULT_SWEEP_POLICY, NOW);
    assert.equal(run.disposed(pr.prNumber)?.disposition, expected.disposition);
    assert.equal(run.disposed(pr.prNumber)?.blocker, expected.blocker);
    assert.equal(run.disposed(pr.prNumber)?.reason, expected.reason);
    assert.equal(run.disposed(pr.prNumber)?.ci_pending_reread, undefined);
  }
  assert.deepEqual(run.armed, []);
  const refreshed = await sweep([pending()], () => async () => pending({ checksState: "green", mergeState: "dirty" }));
  assert.equal(refreshed.disposed()?.ci_pending_reread, true);
  assert.equal(refreshed.disposed()?.blocker, "conflict");
  assert.deepEqual(refreshed.armed, []);
});

test("W1-T13594: running or unreadable ci stays held and preview performs no read", async () => {
  for (const read of [async () => pending(), async () => undefined, async () => pending({ rollupUnreadable: true }),
    async () => { throw new Error("HTTP 502"); }]) {
    const run = await sweep([pending()], () => read);
    assert.equal(run.disposed()?.disposition, "wait");
    assert.equal(run.disposed()?.blocker, "awaiting-ci");
    assert.deepEqual(run.armed, []);
  }
  await sweep([pending()], () => async () => assert.fail("preview must not read"), { dryRun: true });
});
