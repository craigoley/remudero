import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergePlanBlobs, type Plan } from "#src/lib/plan.js";
import {
  lightPassHeadContractRefresh, runSweepLightPass, withSweepTaskReaders, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { unmetFromLedger } from "#src/lib/tick-read-worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// remudero#22660 (W1-T17222), 2026-12-17: review refused one path outside the task's merge-base scope, the ops record was
// corrected to declare it, and the sweep's refresh answered up-to-date because main's tip was still the commit the branch
// held. Every later pass read that attempt as spent, so fix rounds ran on a head no review could pass until main moved.
const OPS_REPOSITORY = "craigoley/remudero-ops";
const TASK_ID = "W1-T17222";
const PR_NUMBER = 22660;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const HEAD = "7d0e93c4a1f25b86e0c3d9a4f7b2e15c8a6d3f90";
const MAIN_AT_ANSWER = "2c4f4d312c8e6a1b0f97d5e3c4a2b1908f6e7d5c";
const MAIN_MOVED = "9a41c07e5d3b2f86a1e0c4d7b9f3e25a6c8d1b04";
const REFUSED = "test/sweep/a-fix-round-reads-its-task-record-at-the-merge-base.test.ts";
const DECLARED = ["src/lib/sweep.ts", "test/sweep/a-pull-request-refused-for-scope-waits-for-its-record.test.ts", REFUSED];
const SCOPE_CLAIM = "the diff stays inside the task's declared files";
const ATTEMPT = "sweep.head_contract_refresh.attempted";
const REFRESH = "sweep.contract_amended.refresh";
const NOW = Date.parse("2026-12-17T10:01:33Z");
type Row = Record<string, unknown>;

/** The reason review.ts writes for the merge-base scope refusal, `${defect}: ${message}`, worded as the
 *  acceptance-author-gate's canonical scope check words it for the paths outside the merge-base files. */
function scopeReason(merged: string[], changed: string[]): string {
  const undeclared = changed.filter(path => !merged.includes(path));
  assert.ok(undeclared.length > 0, "the fixture's diff must exceed its merge-base scope");
  return `canonical-task-scope-exceeded: ${TASK_ID} changes paths outside its merge-base scope: ` +
    `${undeclared.map(path => JSON.stringify(path)).join(", ")}. Merge a separate scope amendment before changing those paths.`;
}
const REASON = scopeReason(DECLARED.slice(0, 2), DECLARED);

/** The review.posted row the review lane appends for a failing verdict, with every criterion it names. */
function reviewPosted(criteria: Array<{ claim: string; reason: string }> = [{ claim: SCOPE_CLAIM, reason: REASON }]): Row {
  const judged = criteria.map(({ claim, reason }) => ({ claim, proof: "", met: false, floorMet: false, reason, proof_exec: "not_executable" }));
  return {
    ts: "2026-12-17T09:53:54.000Z", run_id: "DAEMON-review-22660", task_id: TASK_ID, step: "review.posted",
    context: "remudero-review", state: "failure", head_sha: HEAD, pr_url: PR_URL,
    review_record_path: `plan/tasks.d/${TASK_ID}-a-pull-request-refused-for-scope-waits-for-its-record.yaml`,
    decision_verdict: { state: "failure", summary: `${judged.length} criterion unmet: ${criteria[0]!.claim}`, criteria: judged },
    unmet_criteria: criteria.map(({ claim }) => claim), reasons: criteria.map(({ reason }) => reason),
    reviewer_outcome: "completed", proof_exec: judged.map(() => "not_executable"),
  };
}

/** The open-PR view the producer builds for a failing review: its unmet criteria read back off that row. */
function failingView(row: Row, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: PR_NUMBER, prUrl: PR_URL, taskId: TASK_ID, headSha: HEAD, checksState: "green", reviewState: "failure",
    unmetCriteria: unmetFromLedger([row], TASK_ID, PR_URL), priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW).toISOString(), headRefName: `run-${TASK_ID}-1797660000000`, ...over,
  };
}

/** A remudero-ops shard as the catalog serves it, after the record was corrected to declare the refused path. */
function opsShard(id: string, files: string[]): { label: string; text: string } {
  return { label: `plan/tasks.d/${id}-ops-record.yaml`, text: [
    `- id: ${id}`,
    `  title: "A pull request refused for scope waits for its record"`,
    "  repo: remudero",
    "  depends_on: []",
    "  priority: 0.6",
    "  type: implement",
    "  verify: auto",
    "  principles: {tdd: strict}",
    "  risk: low",
    `  origin: "operator-session#scope-wait-2026-12-16"`,
    "  files:",
    ...files.map(path => `    - ${path}`),
    "  status: queued",
    "  attempts: 0",
    "  acceptance:",
    `    - claim: "A refused head waits for its record"`,
    `      proof: "grep: ${id} criterion 1: in ${files[1]}"`,
    "",
  ].join("\n") };
}

type Answer = "updated" | "up-to-date" | "conflict" | "error" | "throws";

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "corrected-record-refresh-retry");
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows: Row[] = [];
  const updates: string[] = [];
  const dispatched: number[] = [];
  const state = { mainTip: MAIN_AT_ANSWER as string | undefined, answer: "up-to-date" as Answer };
  writeFileSync(ledgerPath, "");
  writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPOSITORY, kinds: [] }));
  const append = (row: Row) => {
    rows.push(row);
    appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
  };
  const ops: Plan = mergePlanBlobs([opsShard(TASK_ID, DECLARED)]);
  const deps: SweepDeps = {
    ledgerPath, runId: "corrected-record-refresh-test", now: () => NOW, appendLine: (_path, row) => append(row),
    readTaskContractRevision: () => "current-public-revision",
    // Production's reader answers undefined when the commits/main read failed (`(await readMainCommit())?.sha`).
    readMainTip: async () => state.mainTip,
    updateBranch: async view => {
      updates.push(`${view.prNumber}@${view.headSha.slice(0, 9)}`);
      if (state.answer === "throws") throw new Error("HTTP 422: merge failed");
      return state.answer;
    },
    arm: () => {}, close: () => {}, escalate: () => {},
    dispatchFix: view => { dispatched.push(view.prNumber); },
    claimFixAdmission: () => ({ admitted: true }),
  };
  const readers = {
    reloadPlanForFixImpl: () => mergePlanBlobs([]),
    opsCatalogForContract: { repository: OPS_REPOSITORY, current: () => ({ outcome: "ok" as const, plan: ops }) },
  };
  const select = withSweepTaskReaders(readers, (views: OpenPrView[]) => lightPassHeadContractRefresh(views, deps));
  const sweep = withSweepTaskReaders(readers, (views: OpenPrView[], capability: Awaited<ReturnType<typeof select>>) =>
    runSweepLightPass(views, { ...deps, updateBranch: undefined, ...capability }));
  /** One light pass as the daemon runs it: the selection, then the pass that acts on it. */
  const pass = async (views: OpenPrView[]) => { await sweep(views, await select(views)); };
  return { append, rows, updates, dispatched, state, pass };
}

const REVISION = createHash("sha256").update(JSON.stringify(["review-scope", TASK_ID, [REFUSED]])).digest("hex");
const attempts = (rows: Row[]) => rows.filter(row => row.step === ATTEMPT);
const refreshes = (rows: Row[]) => rows.filter(row => row.step === REFRESH);
const disposedRow = (rows: Row[]) => rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER);

test("W1-T17229 criterion 1: a corrected-record refresh that found nothing to merge is tried again once main has moved", async t => {
  const f = fixture(t);
  const posted = reviewPosted();
  f.append(posted);
  const view = failingView(posted);

  await f.pass([view]);
  assert.deepEqual(f.updates, [`${PR_NUMBER}@7d0e93c4a`], "the corrected record's first refresh runs");
  assert.equal(refreshes(f.rows).at(-1)?.outcome, "up-to-date", "main's tip still held the old record");

  f.state.mainTip = MAIN_MOVED;
  f.state.answer = "updated";
  await f.pass([view]);
  assert.deepEqual(f.updates, [`${PR_NUMBER}@7d0e93c4a`, `${PR_NUMBER}@7d0e93c4a`], "main moved, so the same head is refreshed again");
  assert.deepEqual(attempts(f.rows).map(row => [row.head_sha, row.contract_revision, row.main_sha]),
    [[HEAD, REVISION, MAIN_AT_ANSWER], [HEAD, REVISION, MAIN_MOVED]]);
  assert.deepEqual(refreshes(f.rows).map(row => [row.outcome, row.main_sha]),
    [["up-to-date", MAIN_AT_ANSWER], ["updated", MAIN_MOVED]]);
  assert.deepEqual(f.dispatched, [], "neither pass spent a fix round");

  await f.pass([view]);
  assert.equal(f.updates.length, 2, "the refresh that updated the branch is final at this head");
});

test("W1-T17229 criterion 2: a pull request whose only refusal the corrected record answers waits for main and gets no fix round", async t => {
  const f = fixture(t);
  const posted = reviewPosted();
  f.append(posted);
  const view = failingView(posted);

  await f.pass([view]);
  assert.equal(refreshes(f.rows).at(-1)?.outcome, "up-to-date");
  for (let pass = 0; pass < 2; pass++) await f.pass([view]);
  assert.deepEqual(f.updates, [`${PR_NUMBER}@7d0e93c4a`], "while main holds the tip the answer read, the head is not refreshed again");
  assert.equal(attempts(f.rows).length, 1);
  assert.deepEqual(f.dispatched, [], "no fix round is dispatched while the corrected record waits for main");
  assert.equal(f.rows.some(row => row.step === "fix.dispatch"), false);
  const disposed = disposedRow(f.rows);
  assert.equal(disposed?.disposition, "blocked-fixable");
  assert.equal(disposed?.acted, false);
  assert.match(String(disposed?.stand_down_reason), /waits for main/);
  assert.match(String(disposed?.stand_down_reason), /2c4f4d312c/, "the reason names the main tip the answer read");
  assert.equal(disposed?.record_correction_waits_for_main, MAIN_AT_ANSWER);
});

test("W1-T17229 criterion 2: another unmet criterion, a red check, an old row or an unread main tip still gets its fix round", async t => {
  const fixRound = async (label: string, prepare: (f: ReturnType<typeof fixture>) => OpenPrView) => {
    const f = fixture(t);
    const view = prepare(f);
    await f.pass([view]);
    assert.deepEqual(f.dispatched, [PR_NUMBER], label);
    assert.equal(disposedRow(f.rows)?.record_correction_waits_for_main, undefined, label);
  };
  /** The first pass's real refresh at MAIN_AT_ANSWER, answered up-to-date; the view that pass would hand on. */
  const answered = async (f: ReturnType<typeof fixture>, row = reviewPosted(), over: Partial<OpenPrView> = {}) => {
    f.append(row);
    const view = failingView(row, over);
    await f.pass([view]);
    assert.equal(refreshes(f.rows).at(-1)?.outcome, "up-to-date", "the refresh answered up-to-date");
    f.dispatched.length = 0;
    return view;
  };

  await fixRound("an unmet criterion other than the scope refusal", f => {
    const row = reviewPosted([{ claim: SCOPE_CLAIM, reason: REASON },
      { claim: "the waiting pull request names its record", reason: "proof failed: unit test title matched no test" }]);
    f.append(row);
    f.append({ step: ATTEMPT, run_id: "DAEMON-1", task_id: TASK_ID, pr_number: PR_NUMBER, head_sha: HEAD,
      contract_revision: REVISION, main_sha: MAIN_AT_ANSWER });
    f.append({ step: REFRESH, run_id: "DAEMON-1", task_id: TASK_ID, pr_number: PR_NUMBER, head_sha: HEAD,
      contract_revision: REVISION, main_sha: MAIN_AT_ANSWER, outcome: "up-to-date" });
    return failingView(row);
  });
  const red = fixture(t);
  const redView = await answered(red);
  await red.pass([{ ...redView, checksState: "red", ciFailures: [{ name: "ci-shard (3/8)", logTail: "not ok 4 - the waiting suite" }] }]);
  assert.deepEqual(red.dispatched, [PR_NUMBER], "a red check gets its fix round");

  const legacy = fixture(t);
  const legacyRow = reviewPosted();
  legacy.append(legacyRow);
  // Rows written before the refresh recorded its main tip read as spent, as on origin/main.
  legacy.append({ step: ATTEMPT, run_id: "DAEMON-1", task_id: TASK_ID, pr_number: PR_NUMBER, head_sha: HEAD, contract_revision: REVISION });
  legacy.append({ step: REFRESH, run_id: "DAEMON-1", task_id: TASK_ID, pr_number: PR_NUMBER, head_sha: HEAD,
    contract_revision: REVISION, outcome: "up-to-date" });
  legacy.state.mainTip = MAIN_MOVED;
  await legacy.pass([failingView(legacyRow)]);
  assert.deepEqual(legacy.updates, [], "an old row with no recorded tip is spent");
  assert.deepEqual(legacy.dispatched, [PR_NUMBER], "and the pull request gets its fix round, as on origin/main");

  const unread = fixture(t);
  const unreadView = await answered(unread);
  unread.state.mainTip = undefined;
  await unread.pass([unreadView]);
  assert.deepEqual(unread.updates, [`${PR_NUMBER}@7d0e93c4a`], "an unread main tip reads the attempt as spent");
  assert.deepEqual(unread.dispatched, [PR_NUMBER], "an unread main tip gets the fix round, as on origin/main");
});

test("W1-T17229 criterion 3: a corrected-record refresh that updated, conflicted or failed is not repeated at that head", async t => {
  for (const answer of ["updated", "conflict", "error", "throws"] as const) {
    const f = fixture(t);
    const posted = reviewPosted();
    f.append(posted);
    const view = failingView(posted);
    f.state.answer = answer;
    await f.pass([view]);
    assert.equal(f.updates.length, 1, `${answer}: the first refresh runs`);
    assert.equal(refreshes(f.rows).length, 1, `${answer}: its answer is recorded`);
    f.state.mainTip = MAIN_MOVED;
    f.state.answer = "updated";
    for (let pass = 0; pass < 2; pass++) await f.pass([view]);
    assert.equal(f.updates.length, 1, `${answer}: main moved, and the refresh is still not repeated at that head`);
    assert.equal(attempts(f.rows).length, 1, `${answer}: one attempt for this head and revision`);
    assert.equal(disposedRow(f.rows)?.record_correction_waits_for_main, undefined, `${answer}: nothing waits for main`);
  }
});
