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

// remudero#22133 (W1-T16794): review refused its scope at a merge base older than the ops amendment that declared the
// path, so the record already answered the refusal and only a branch refresh could let review read it.
const OPS_REPOSITORY = "craigoley/remudero-ops";
const TASK_ID = "W1-T16794";
const PR_NUMBER = 22133;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const HEAD = "1ba4180b9c2e7d5a04f8e3b61d9a7c20e5f4b813";
const REFUSED = "scripts/write-only-ledger-step-baseline.json";
const DECLARED = [
  "src/lib/plan-gardener.ts",
  "test/gardeners/the-plan-gardener-settles-a-record-whose-work-merged-elsewhere.test.ts",
  REFUSED,
];
const SCOPE_CLAIM = "the diff stays inside the task's declared files";
const ATTEMPT = "sweep.head_contract_refresh.attempted";
const REFRESH = "sweep.contract_amended.refresh";
const NOW = Date.parse("2026-12-13T04:30:00Z");
type Row = Record<string, unknown>;

/** The reason review.ts writes for the merge-base scope refusal, `${defect}: ${message}`, with the defect and message
 *  exactly as the acceptance-author-gate's canonical scope check words them for the paths outside the merge-base files. */
function scopeReason(taskId: string, merged: string[], changed: string[]): string {
  const undeclared = changed.filter(path => !merged.includes(path));
  assert.ok(undeclared.length > 0, "the fixture's diff must exceed its merge-base scope");
  return `canonical-task-scope-exceeded: ${taskId} changes paths outside its merge-base scope: ` +
    `${undeclared.map(path => JSON.stringify(path)).join(", ")}. Merge a separate scope amendment before changing those paths.`;
}

const MERGE_BASE_FILES = DECLARED.slice(0, 2);
const REASON = scopeReason(TASK_ID, MERGE_BASE_FILES, DECLARED);

/** The review.posted row the review lane appends for a failing verdict, in the fields the open-PR view reads. */
function reviewPosted(reason = REASON, headSha = HEAD, claim = SCOPE_CLAIM): Row {
  const criterion = { claim, proof: "", met: false, floorMet: false, reason, proof_exec: "not_executable" };
  return {
    ts: "2026-12-13T02:26:41.000Z", run_id: "DAEMON-review-22133", task_id: TASK_ID, step: "review.posted",
    context: "remudero-review", state: "failure", head_sha: headSha, pr_url: PR_URL,
    review_record_path: `plan/tasks.d/${TASK_ID}-the-plan-gardener-settles-a-record-whose-work-merged-elsewhere.yaml`,
    decision_verdict: { state: "failure", summary: `1 criterion unmet: ${claim}`, criteria: [criterion] },
    unmet_criteria: [claim], reasons: [reason], reviewer_outcome: "completed", proof_exec: ["not_executable"],
  };
}

/** The open-PR view the producer builds for a failing review: its unmet criteria read back off that row. */
function failingView(row = reviewPosted(), over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: PR_NUMBER, prUrl: PR_URL, taskId: TASK_ID, headSha: String(row.head_sha), checksState: "green",
    reviewState: "failure", unmetCriteria: unmetFromLedger([row], TASK_ID, PR_URL), priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(), ...over,
  };
}

/** A remudero-ops shard as the catalog serves it, with W1-T16794's own record fields. */
function opsShard(id: string, files: string[]): { label: string; text: string } {
  return { label: `plan/tasks.d/${id}-ops-record.yaml`, text: [
    `- id: ${id}`,
    `  title: "The plan gardener settles a queued record whose work merged elsewhere"`,
    "  repo: remudero",
    "  depends_on: []",
    "  priority: 1",
    "  type: implement",
    "  verify: auto",
    "  principles: {tdd: strict}",
    "  risk: high # spans the plan gardener and the ledger-step baseline",
    "  band_meaning: span",
    `  origin: "operator-session#settle-work-merged-elsewhere-2026-12-12"`,
    "  files:",
    ...files.map(path => `    - ${path}`),
    "  status: queued",
    "  attempts: 0",
    "  acceptance:",
    `    - claim: "A queued task whose held rebuild merged gets one retire action naming the rebuild"`,
    `      proof: "grep: ${id} criterion 1: in ${files[1] ?? files[0]}"`,
    "",
  ].join("\n") };
}

type OpsRead = "ok" | "last-good" | "unreadable" | "absent";

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "review-scope-refresh");
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows: Row[] = [];
  const updates: string[] = [];
  const dispatched: number[] = [];
  const state = {
    opsRecords: new Map<string, string[]>([[TASK_ID, DECLARED]]), publicRecords: new Map<string, string[]>(),
    opsRead: "ok" as OpsRead,
  };
  writeFileSync(ledgerPath, "");
  writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPOSITORY, kinds: [] }));
  const append = (row: Row) => {
    rows.push(row);
    appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
  };
  const plan = (records: Map<string, string[]>): Plan =>
    mergePlanBlobs([...records].map(([id, files]) => opsShard(id, files)));
  const deps: SweepDeps = {
    ledgerPath, runId: "review-scope-refresh-test", now: () => NOW, appendLine: (_path, row) => append(row),
    readTaskContractRevision: () => "current-public-revision",
    updateBranch: async view => {
      assert.ok(rows.some(row => row.step === ATTEMPT && row.pr_number === view.prNumber && row.head_sha === view.headSha),
        "the attempt is recorded before the branch update");
      updates.push(`${view.prNumber}@${view.headSha.slice(0, 9)}`);
      return "updated" as const;
    },
    arm: () => {}, close: () => {}, escalate: () => {},
    dispatchFix: view => { dispatched.push(view.prNumber); },
    claimFixAdmission: () => assert.fail("a scope refresh does not admit a fix worker"),
  };
  const select = withSweepTaskReaders({
    reloadPlanForFixImpl: () => plan(state.publicRecords),
    opsCatalogForContract: { repository: OPS_REPOSITORY, current: () => {
      if (state.opsRead === "absent") return undefined;
      if (state.opsRead === "unreadable") return { outcome: "api-error" as never };
      const snapshot = { outcome: "ok" as const, plan: plan(state.opsRecords) };
      return state.opsRead === "last-good"
        ? { ...snapshot, lastGood: { refusal: "api-error" as never, snapshotAgeMs: 60_000 } } : snapshot;
    } },
  }, (views: OpenPrView[]) => lightPassHeadContractRefresh(views, deps));
  const run = async (views: OpenPrView[], capability: Awaited<ReturnType<typeof select>>) =>
    runSweepLightPass(views, { ...deps, updateBranch: undefined, ...capability });
  return { append, rows, updates, dispatched, state, select, run };
}

const reviewScopeRevision = (paths: string[], taskId = TASK_ID) =>
  createHash("sha256").update(JSON.stringify(["review-scope", taskId, [...paths].sort()])).digest("hex");

test("W1-T16835 criterion 1: a merge-base scope refusal the current ops record declares selects a refresh of that head", async t => {
  const f = fixture(t);
  const posted = reviewPosted();
  f.append(posted);
  const view = failingView(posted);
  assert.equal(view.unmetCriteria[0]?.reason, REASON, "the view carries the review's reason verbatim");
  assert.match(REASON, /^canonical-task-scope-exceeded: W1-T16794 changes paths outside its merge-base scope: "scripts\/write-only-ledger-step-baseline\.json"\. /);
  assert.equal(f.rows.some(row => row.step === "fix.scope_amendment"), false, "no fix round filed the amendment");

  const selected = await f.select([view]);
  const refresh = selected.headContractOpsScopeRefreshFor?.(view);
  assert.ok(refresh, "the refused head is selected for a refresh");
  assert.equal(refresh.revision, reviewScopeRevision([REFUSED]));
  assert.equal(refresh.isCurrent(), true);
  assert.equal(selected.headContractOpsScopeRefreshFor?.({ ...view, headSha: "2".repeat(40) }), undefined,
    "the selection names this head only");
});

test("W1-T16835 criterion 2: the selected head takes main once, writes its rows and dispatches no fix round", async t => {
  const f = fixture(t);
  const posted = reviewPosted();
  f.append(posted);
  const view = failingView(posted);
  const revision = reviewScopeRevision([REFUSED]);

  await f.run([view], await f.select([view]));
  assert.deepEqual(f.updates, [`${PR_NUMBER}@1ba4180b9`]);
  const disposed = f.rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER);
  assert.equal(disposed?.disposition, "blocked-fixable");
  assert.deepEqual(f.rows.filter(row => row.step === ATTEMPT).map(row => [row.task_id, row.pr_number, row.head_sha, row.contract_revision]),
    [[TASK_ID, PR_NUMBER, HEAD, revision]]);
  assert.deepEqual(f.rows.filter(row => row.step === REFRESH).map(row => [row.pr_number, row.head_sha, row.contract_revision, row.outcome]),
    [[PR_NUMBER, HEAD, revision, "updated"]]);
  assert.deepEqual(f.dispatched, [], "no fix round in the refreshing pass");
  assert.equal(f.rows.some(row => row.step === "fix.dispatch"), false);

  await f.run([view], await f.select([view]));
  assert.deepEqual(f.updates, [`${PR_NUMBER}@1ba4180b9`], "a second pass at the same head refreshes nothing");
  assert.equal(f.rows.filter(row => row.step === ATTEMPT).length, 1);
});

test("W1-T16835 criterion 3: an undeclared path, another refusal, a non-failing review, a public task or a stale ops read selects nothing", async t => {
  const selectsNothing = async (label: string, prepare: (f: ReturnType<typeof fixture>) => OpenPrView) => {
    const f = fixture(t);
    const view = prepare(f);
    const selected = await f.select([view]);
    assert.equal(selected.headContractOpsScopeRefreshFor?.(view), undefined, label);
    await f.run([view], selected);
    assert.deepEqual(f.updates, [], label);
  };
  const posted = (f: ReturnType<typeof fixture>, row = reviewPosted()) => { f.append(row); return failingView(row); };

  await selectsNothing("one cited path undeclared in the current record", f => posted(f,
    reviewPosted(scopeReason(TASK_ID, MERGE_BASE_FILES, [...DECLARED, "src/lib/ledger.ts"]))));
  await selectsNothing("the current record still lacks the cited path", f => {
    f.state.opsRecords.set(TASK_ID, MERGE_BASE_FILES);
    return posted(f);
  });
  await selectsNothing("an unreadable merge-base scope refusal", f => {
    const unreadable = `canonical-task-scope-unreadable: Cannot verify ${TASK_ID}'s declared files at the merge base. ` +
      "Resolve the committed task scope before retrying.";
    return posted(f, reviewPosted(`${unreadable} outside its merge-base scope: "${REFUSED}"`));
  });
  await selectsNothing("an ordinary unmet criterion that quotes the path", f => posted(f, reviewPosted(
    `proof failed: grep found no match for "${REFUSED}" outside its merge-base scope: "${REFUSED}"`, HEAD,
    "the ledger-step baseline is regenerated")));
  await selectsNothing("a scope refusal that quotes no path", f => posted(f,
    reviewPosted(`canonical-task-scope-exceeded: ${TASK_ID} changes paths outside its merge-base scope: . Merge a separate scope amendment before changing those paths.`)));
  for (const reviewState of ["pending", "none", "success"] as const) {
    await selectsNothing(`remudero-review ${reviewState} at the head`, f => ({ ...posted(f), reviewState }));
  }
  await selectsNothing("the refreshed head has no review yet", f => {
    posted(f);
    return { ...failingView(), headSha: "3".repeat(40), reviewState: "none", unmetCriteria: [] };
  });
  await selectsNothing("a task in the public catalog", f => {
    f.state.publicRecords.set(TASK_ID, DECLARED);
    return posted(f);
  });
  for (const opsRead of ["last-good", "unreadable", "absent"] as const) {
    await selectsNothing(`an ops catalog read that is ${opsRead}`, f => {
      f.state.opsRead = opsRead;
      return posted(f);
    });
  }
});

test("W1-T16835 criterion 4: the public and fix-lane amendment selections keep their picks and order before a review-scope refresh", async t => {
  const f = fixture(t);
  const amendmentUrl = `https://github.com/${OPS_REPOSITORY}/pull/4046`;
  const amendedPaths = ["scripts/amended.json", "src/lib/amended.ts"];
  const reviewHead = failingView();
  const opsAmended: OpenPrView = { ...failingView(), prNumber: 22140, prUrl: "https://github.com/craigoley/remudero/pull/22140",
    taskId: "W1-T16800", headSha: "4".repeat(40), checksState: "red", reviewState: "pending", unmetCriteria: [],
    priorStrikes: 1, ciFailures: [{ name: "ci-shard (1/8)", logTail: "not ok 1 - the amended suite" }] };
  const publicHold: OpenPrView = { ...opsAmended, prNumber: 22150, prUrl: "https://github.com/craigoley/remudero/pull/22150",
    taskId: "W1-T16810", headSha: "5".repeat(40) };
  f.state.opsRecords.set(String(opsAmended.taskId), ["src/lib/original.ts", ...amendedPaths]);
  f.append(reviewPosted());
  const dispatch = { task_id: opsAmended.taskId, head_sha: opsAmended.headSha, run_id: "DAEMON-1-fix",
    round_id: `fix-${opsAmended.prNumber}-${opsAmended.headSha}`, strike: 1 };
  f.append({ ...dispatch, step: "fix.dispatch", pr_number: opsAmended.prNumber, pr_url: opsAmended.prUrl, mode: "ci-log" });
  f.append({ ...dispatch, step: "fix.scope_amendment", catalog: "ops", kind: "created", outcome: "created",
    pr_number: opsAmended.prNumber, amendment_url: amendmentUrl, amendmentNumber: 4046, paths: amendedPaths });
  f.append({ ...dispatch, step: "fix.done", subtype: "scope_amendment_pending", fix_outcome: "NEEDS_SCOPE" });
  f.append({ step: "fix.contract_hold", kind: "open-escalation", task_id: publicHold.taskId, pr_url: publicHold.prUrl,
    head_sha: publicHold.headSha, contract_revision: "old-public-revision" });
  const views = [opsAmended, publicHold, reviewHead];

  for (let pass = 0; pass < 2; pass++) await f.run(views, await f.select(views));
  assert.deepEqual(f.rows.filter(row => row.step === ATTEMPT).map(row => [row.pr_number, row.head_sha, row.contract_revision]), [
    [publicHold.prNumber, publicHold.headSha, "current-public-revision"],
    [opsAmended.prNumber, opsAmended.headSha,
      createHash("sha256").update(JSON.stringify([amendmentUrl, amendedPaths])).digest("hex")],
  ], "the public hold takes the first pass and the fix-lane amendment the second, as on origin/main");
  assert.deepEqual(f.updates, [`${publicHold.prNumber}@555555555`, `${opsAmended.prNumber}@444444444`]);
});
