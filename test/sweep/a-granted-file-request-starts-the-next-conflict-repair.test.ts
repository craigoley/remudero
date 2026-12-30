// W1-T19858: a conflict repair that asked for more files held its head after the task record gained them, so no
// further repair ran. These tests pin the repair that follows a changed record, and the holds that still stand.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fixSeedRead, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const RUN = "fixture-sweep";
const HEAD = "c24de7dbe36087ac949ace2a867e014f6b3e6d18";
const TASK = "W1-T17210";
const FILE = "src/cli/commands/run-task-verb.ts";
const AT = "2026-12-27T18:12:50.856Z", MERGED_AT = "2026-12-27T18:20:00.000Z";
const ASKED_ON = "contract-A", GRANTED = "contract-B";
const AMENDMENT = "https://github.com/o/ops/pull/77";

const pr: OpenPrView = {
  prNumber: 24821, headSha: HEAD, prUrl: "https://github.com/o/r/pull/24821", taskId: TASK,
  headRefName: `run-${TASK}-1798390628633`, reviewState: "success", checksState: "green", unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: AT, autoMergeArmed: false, mergeState: "dirty",
  mergeConflict: { files: [{ path: FILE, oursDeleted: 7, theirsDeleted: 35 }], oursLog: "branch changes", theirsLog: "main changes" },
};
const child = `work-fix-dispatch-${TASK}-1798394926763-4c9b`;
const row = { task_id: TASK, pr_number: pr.prNumber, head_sha: HEAD, run_id: child, round_id: `${child}:1` };
const seed = { step: "sweep.disposed", task_id: TASK, run_id: "DAEMON-1", ts: AT, pr_number: pr.prNumber, head_sha: HEAD,
  acted: true, disposition: "conflicted" };
const dispatch = { ...row, step: "fix.dispatch", mode: "merge-conflict" };
// The amendment the round opened, as the fix rung records it: an ops amendment's merge has no pr.terminal row here.
const opened = { ...row, step: "fix.scope_amendment", ts: AT, outcome: "created", paths: [FILE], amendment_url: AMENDMENT,
  amendmentNumber: 77 };
// The two ends the fix rung writes for a round that asked for files (a pending amendment, and a refused commit).
const asks: Row[] = [
  { ...row, step: "fix.done", ts: AT, subtype: "scope_amendment_pending", fix_outcome: "NEEDS_SCOPE", contract_revision: ASKED_ON },
  { ...row, step: "fix.done", ts: AT, subtype: "commit_refused", worker_subtype: "success", fix_outcome: "NEEDS_SCOPE",
    contract_revision: ASKED_ON },
];

/** `passes` sweep passes over `rows` with the task record read as `record` (a thrown read is an unreadable record) and the
 *  amendment's merge time read live as `mergedAt`. */
async function sweep(t: TestContext, rows: Row[], record: () => string | undefined, passes = 1, mergedAt: string | null = null) {
  const ledger = writeLedger(rows, { scope: t });
  const dispatched: string[] = [];
  for (let pass = 0; pass < passes; pass++) {
    await runSweep([pr], {
      runId: RUN, ledgerPath: ledger.path, now: () => Date.parse(AT) + 30 * 60_000,
      readTaskContractRevision: record,
      readAmendmentMergedAt: async url => url === AMENDMENT ? mergedAt : undefined,
      dispatchFix: view => {
        dispatched.push(view.headSha);
        // The repair this pass started is running: it has written its dispatch row and nothing after it.
        ledger.append([{ ...dispatch, run_id: `${child}-${pass}`, round_id: `${child}-${pass}:1` }]);
      },
      arm: () => assert.fail("a conflicted PR cannot arm"), close: () => assert.fail("a conflicted PR cannot close"),
      escalate: () => undefined,
    });
  }
  // ledger-read-intent: live
  const disposition = readLedgerLines(ledger.path).findLast(line => line.step === "sweep.disposed" && line.run_id === RUN);
  assert.ok(disposition, "the pass records a disposition");
  return { dispatched, disposition };
}

test("W1-T19858 criterion 1: a changed record starts one new conflict repair at the same head", async t => {
  for (const asked of asks) {
    for (const mergedAt of [null, MERGED_AT]) {
      const label = `${String(asked.subtype)}, amendment merged at ${String(mergedAt)}`;
      const rows = [seed, dispatch, opened, asked];
      assert.equal(fixSeedRead(rows, pr, RUN, undefined, true)?.kind, "ended", label);
      const { dispatched, disposition } = await sweep(t, rows, () => GRANTED, 3, mergedAt);
      assert.deepEqual(dispatched, [HEAD], `${label}: one repair, at the same head: ${String(disposition.stand_down_reason)}`);
      assert.equal(disposition.disposition, "conflicted", label);
    }
  }
});

test("W1-T19858 criterion 2: an unanswered request for files still holds the head", async t => {
  for (const asked of asks) {
    for (const [name, rows, record] of [
      ["the record is unchanged", [seed, dispatch, opened, asked], () => ASKED_ON],
      ["the record is unreadable", [seed, dispatch, opened, asked], () => { throw new Error("catalog unreadable"); }],
      ["no record is wired", [seed, dispatch, opened, asked], () => undefined],
      ["the round names no record it read", [seed, dispatch, opened, { ...asked, contract_revision: undefined }], () => GRANTED],
    ] as const) {
      // The amendment has merged, so the round's own scope wait is over; only the record can say the files are granted.
      const label = `${String(asked.subtype)}: ${name}`;
      assert.equal(fixSeedRead(rows, pr, RUN)?.kind, "live", label);
      const { dispatched, disposition } = await sweep(t, [...rows], record, 2, MERGED_AT);
      assert.deepEqual(dispatched, [], label);
      assert.match(String(disposition.stand_down_reason), /fix already dispatched for this head/, label);
    }
  }
});

test("W1-T19858 criterion 3: a running repair is not doubled", async t => {
  for (const asked of asks) {
    const label = String(asked.subtype);
    const running = { ...dispatch, run_id: `${child}-later`, round_id: `${child}-later:1` };
    const rows = [seed, dispatch, opened, asked, running];
    assert.equal(fixSeedRead(rows, pr, RUN, undefined, true)?.kind, "live", label);
    const { dispatched, disposition } = await sweep(t, rows, () => GRANTED, 2, MERGED_AT);
    assert.deepEqual(dispatched, [], label);
    assert.match(String(disposition.stand_down_reason), /fix already dispatched for this head/, label);
  }
});
