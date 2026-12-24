import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergePlanBlobs, type Plan, type Task } from "#src/lib/plan.js";
import {
  lightPassHeadContractRefresh, runSweepLightPass, withSweepTaskReaders, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { unmetFromLedger } from "#src/lib/tick-read-worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// remudero#22658 (W1-T16664), 2026-12-17: the operator corrected the task's ops record at about 13:31Z to declare the
// path its fix round had escalated. At 13:34:25Z the sweep took main into the branch for that amendment, but main's tip
// was a commit of 13:28:01Z. Review reads an ops task's scope as of its merge base's commit time, so no review of the
// refreshed head could read the correction, and the branch was refreshed a second time once main moved.
const OPS_REPOSITORY = "craigoley/remudero-ops";
const TASK_ID = "W1-T16664";
const PR_NUMBER = 22658;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const HEAD = "d8f0d2ea11134cb46c69752bbebe46d90188ce16";
const MAIN_AT_REFRESH = { sha: "78a9c3ceb7e2d14a6b05c9f83d1e7a42b6c0f915", committedAt: "2026-12-17T13:28:01Z" };
const MAIN_MOVED = { sha: "b31e07a9c4d25f86e1a0c3b7d9f42e6a5c8d0b17", committedAt: "2026-12-17T13:52:40Z" };
const FILED_AT = "2026-12-17T09:40:12Z";
const CORRECTED_AT = "2026-12-17T13:31:07Z";
const UNRELATED_AT = "2026-12-17T14:05:19Z";
const PASS_AT = Date.parse("2026-12-17T13:34:25Z");
const SHARD = `tasks.d/${TASK_ID}-a-branch-named-id-no-catalog-holds-is-reviewed-as-untasked.yaml`;
const ESCALATED = ["src/lib/review.ts", "src/lib/task-dispatch-hold.ts"];
const FILED = ["src/cli/commands/review.ts", "test/review/a-branch-named-id-no-catalog-holds-is-reviewed-as-untasked.test.ts"];
const CORRECTED = [...FILED, ...ESCALATED];
const ATTEMPT = "sweep.head_contract_refresh.attempted";
const REFRESH = "sweep.contract_amended.refresh";
type Row = Record<string, unknown>;

/** A remudero-ops task file as the ops catalog serves it. */
function shardText(files: readonly string[]): string {
  return [
    `- id: ${TASK_ID}`,
    `  title: "A branch-named id no catalog holds is reviewed as untasked"`,
    "  repo: remudero",
    "  depends_on: []",
    "  priority: 0.6",
    "  type: implement",
    "  verify: auto",
    "  principles: {tdd: strict}",
    "  risk: low",
    `  origin: "operator-session#untasked-branch-review-2026-12-16"`,
    "  files:",
    ...files.map(path => `    - ${path}`),
    "  status: queued",
    "  attempts: 0",
    "  acceptance:",
    `    - claim: "A branch-named id no catalog holds is reviewed as untasked"`,
    `      proof: "grep: ${TASK_ID} criterion 1 in ${FILED[1]}"`,
    "",
  ].join("\n");
}
const opsPlan = (files: readonly string[]): Plan => mergePlanBlobs([{ label: SHARD, text: shardText(files) }]);
/** escalate.ts taskContractRevision's digest (id, sorted files, claim/proof pairs): what readTaskContractRevision answers. */
const contractRevision = (task: Task) => createHash("sha256").update(JSON.stringify({ id: task.id, files: [...(task.files ?? [])].sort(),
  acceptance: (task.acceptance ?? []).map(({ claim, proof }) => ({ claim, proof })) })).digest("hex");
const revisionOf = (plan: Plan) => contractRevision(plan.byId.get(TASK_ID)!);

/** One commit in the ops working tree, stamped at `at` as the committer and author time. */
function commitAt(dir: string, at: string, message: string): string {
  const env = { ...process.env, GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name, GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
    GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name, GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
    GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
  const run = (...args: string[]) => execFileSync("git", ["-c", "maintenance.auto=false", "-c", "commit.gpgsign=false", "-C", dir, ...args],
    { encoding: "utf8", env }).trim();
  run("add", "-A");
  run("commit", "--quiet", "-m", message);
  return run("rev-parse", "HEAD");
}

/** The failing review.posted row of #22658: one unmet criterion, judged on its proof, not on scope. */
function reviewPosted(criteria = [{ claim: "A branch-named id no catalog holds is reviewed as untasked",
  reason: "proof executed and PASSED on the PR head — NOTE: reviewer judged the proof non-responsive (semantic downgrade)" }]): Row {
  const judged = criteria.map(({ claim, reason }) => ({ claim, proof: "", met: false, floorMet: false, reason, proof_exec: "executed_pass" }));
  return {
    ts: "2026-12-17T12:41:09.000Z", run_id: "DAEMON-review-22658", task_id: TASK_ID, step: "review.posted",
    context: "remudero-review", state: "failure", head_sha: HEAD, pr_url: PR_URL, review_record_path: `plan/${SHARD}`,
    decision_verdict: { state: "failure", summary: `${judged.length} criterion unmet: ${criteria[0]!.claim}`, criteria: judged },
    unmet_criteria: criteria.map(({ claim }) => claim), reasons: criteria.map(({ reason }) => reason),
    reviewer_outcome: "completed", proof_exec: judged.map(() => "executed_pass"),
  };
}

/** The fix lane's instrument-scope escalation at this head, as the fix round writes it, under the record it read then. */
function scopeEscalated(contractRevision: string): Row {
  return {
    ts: "2026-12-17T10:09:42.919Z", run_id: "work-fix-dispatch-W1-T16664-1797499396914-2689", task_id: TASK_ID,
    step: "fix.scope_amendment", lane: "sweep-fix", pr_number: PR_NUMBER, outcome: "instrument-escalated",
    identity_key: "544fd8b6a3f06e0f5aaf8835c7d83c856c29f9f5b9139b7f25982e1025cc7857", paths: ESCALATED, head_sha: HEAD,
    round_id: "work-fix-dispatch-W1-T16664-1797499396914-2689:1:1797499705051",
    issue_url: "https://github.com/craigoley/remudero-ops/issues/4749", reason: "instrument scope need escalated",
    contract_revision: contractRevision, actor: "run_child",
  };
}

/** The reason review.ts writes for the merge-base scope refusal of one path the merge-base record lacks. */
const SCOPE_CLAIM = "the diff stays inside the task's declared files";
const SCOPE_REASON = `canonical-task-scope-exceeded: ${TASK_ID} changes paths outside its merge-base scope: ` +
  `${JSON.stringify(ESCALATED[1])}. Merge a separate scope amendment before changing those paths.`;

function failingView(row: Row): OpenPrView {
  return {
    prNumber: PR_NUMBER, prUrl: PR_URL, taskId: TASK_ID, headSha: HEAD, checksState: "green", reviewState: "failure",
    unmetCriteria: unmetFromLedger([row], TASK_ID, PR_URL), priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(PASS_AT).toISOString(), headRefName: `run-${TASK_ID}-1797480000000`,
  };
}

interface Options {
  /** Core's own plan holds the task record (it is not an ops record). */
  publicRecord?: boolean;
  /** The ops commit the catalog snapshot is bound to; default the checkout's tip. */
  snapshotCommit?: (tip: string) => string;
  /** An ops commit after the correction that changes another task's file. */
  unrelatedAfter?: boolean;
}

function fixture(t: TestContext, options: Options = {}) {
  const { dir: root } = ownedFixtureDir(t, "corrected-record-wait");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "repos"));
  const ledgerPath = join(stateDir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPOSITORY, kinds: [] }));
  // The host's ops checkout sits beside the state directory, at <config root>/repos/<name>.
  const ops = gitRepo({ scope: t, seedCommit: false, kind: "ops-catalog" });
  symlinkSync(ops.dir, join(root, "repos", "remudero-ops"));
  mkdirSync(join(ops.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(ops.dir, "plan", SHARD), shardText(FILED));
  commitAt(ops.dir, FILED_AT, `file ${TASK_ID}`);
  writeFileSync(join(ops.dir, "plan", SHARD), shardText(CORRECTED));
  const correction = commitAt(ops.dir, CORRECTED_AT, `amend ${TASK_ID}: declare the escalated paths`);
  let tip = correction;
  if (options.unrelatedAfter) {
    writeFileSync(join(ops.dir, "plan", "tasks.d", "W1-T17301-another-record.yaml"), shardText(["src/lib/plan.ts"]).replaceAll(TASK_ID, "W1-T17301"));
    tip = commitAt(ops.dir, UNRELATED_AT, "file W1-T17301");
  }
  const rows: Row[] = [];
  const updates: string[] = [];
  const dispatched: number[] = [];
  const state = { main: MAIN_AT_REFRESH as { sha: string; committedAt: string } | undefined, mainTip: MAIN_AT_REFRESH.sha as string | undefined };
  const append = (row: Row) => {
    rows.push(row);
    appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
  };
  const corrected = opsPlan(CORRECTED);
  const publicPlan = options.publicRecord
    ? mergePlanBlobs([{ label: `plan/${SHARD}`, text: shardText(CORRECTED) }]) : mergePlanBlobs([]);
  const snapshot = { outcome: "ok" as const, plan: corrected, opsCommit: options.snapshotCommit?.(tip) ?? tip };
  // Production's readContractTask: core's own plan first, then the bound ops catalog.
  const contractTask = (id: string) => publicPlan.byId.get(id) ?? corrected.byId.get(id);
  const deps: SweepDeps = {
    ledgerPath, runId: "corrected-record-wait-test", now: () => PASS_AT, appendLine: (_path, row) => append(row),
    readTaskContractRevision: id => { const task = contractTask(id); return task && contractRevision(task); },
    // Production reads both from one cached commits/main response; either answers undefined when that read failed.
    readMainRepair: async () => state.main,
    readMainTip: async () => state.mainTip,
    updateBranch: async view => { updates.push(`${view.prNumber}@${view.headSha.slice(0, 9)}`); return "updated" as const; },
    arm: () => {}, close: () => {}, escalate: () => {},
    dispatchFix: view => { dispatched.push(view.prNumber); },
    claimFixAdmission: () => ({ admitted: true }),
  };
  const readers = {
    reloadPlanForFixImpl: () => publicPlan,
    opsCatalogForContract: { repository: OPS_REPOSITORY, current: () => snapshot },
  };
  const select = withSweepTaskReaders(readers, (views: OpenPrView[]) => lightPassHeadContractRefresh(views, deps));
  const sweep = withSweepTaskReaders(readers, (views: OpenPrView[], over: Partial<SweepDeps>) => runSweepLightPass(views, { ...deps, ...over }));
  /** One light pass as the daemon runs it: the selection, then the pass that acts on it. */
  const pass = async (views: OpenPrView[]) => { await sweep(views, { updateBranch: undefined, ...await select(views) }); };
  /** A full-sweep-shaped pass: update-branch is wired, and no light-pass capability is handed in. */
  const fullPass = async (views: OpenPrView[]) => { await sweep(views, {}); };
  return { append, rows, updates, dispatched, state, pass, fullPass, correction, filedRevision: revisionOf(opsPlan(FILED)) };
}

const attempts = (rows: Row[]) => rows.filter(row => row.step === ATTEMPT);
const refreshes = (rows: Row[]) => rows.filter(row => row.step === REFRESH);
const disposedRows = (rows: Row[]) => rows.filter(row => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER);
const moveMain = (f: ReturnType<typeof fixture>) => { f.state.main = MAIN_MOVED; f.state.mainTip = MAIN_MOVED.sha; };

/** The disposition row of a pass that waited: it names the correction and main's tip, and says it waits for main. */
function assertWaitRow(row: Row | undefined, correction: string, label: string) {
  assert.ok(row, `${label}: the pass wrote its disposition row`);
  assert.equal(row.acted, false, label);
  assert.match(String(row.stand_down_reason), /the corrected task record waits for main/, label);
  assert.ok(String(row.stand_down_reason).includes(correction.slice(0, 12)), `${label}: the reason names the correction's ops commit`);
  assert.ok(String(row.stand_down_reason).includes(MAIN_AT_REFRESH.sha.slice(0, 10)), `${label}: the reason names main's tip`);
  assert.equal(row.record_correction_waits_for_main, MAIN_AT_REFRESH.sha, label);
  assert.equal(row.correction_commit, correction, label);
  assert.equal(Date.parse(String(row.correction_committed_at)), Date.parse(CORRECTED_AT), label);
  assert.equal(row.main_committed_at, MAIN_AT_REFRESH.committedAt, label);
}

test("W1-T17248 criterion 1: a corrected record is not refreshed for while main is older than the correction", async t => {
  // The #22658 replay: an instrument-scope escalation whose record the operator corrected, the amendment refresh the
  // light pass hands in (refreshOnAmendment behind the selected capability).
  const f = fixture(t);
  const posted = reviewPosted();
  f.append(posted);
  f.append(scopeEscalated(f.filedRevision));
  const view = failingView(posted);
  await f.pass([view]);
  assert.deepEqual(f.updates, [], "main's tip 13:28:01Z is older than the correction 13:31:07Z, so the branch is not updated");
  assert.deepEqual(refreshes(f.rows), [], "no contract-amended refresh row");
  assertWaitRow(disposedRows(f.rows).at(-1), f.correction, "scope escalation, light pass");
  assert.equal(disposedRows(f.rows).at(-1)?.operator_scope_hold, "instrument");

  // The same wait on a full-sweep-shaped pass, where refreshOnAmendment takes main in without the selected capability.
  const full = fixture(t);
  full.append(posted);
  full.append(scopeEscalated(full.filedRevision));
  await full.fullPass([view]);
  assert.deepEqual(full.updates, [], "a pass with update-branch wired waits too");
  assert.deepEqual(refreshes(full.rows), []);
  assertWaitRow(disposedRows(full.rows).at(-1), full.correction, "scope escalation, full pass");

  // W1-T16835's ops capability: the review's merge-base scope refusal names a path the corrected record declares.
  const scoped = fixture(t);
  const refused = reviewPosted([{ claim: SCOPE_CLAIM, reason: SCOPE_REASON }]);
  scoped.append(refused);
  await scoped.pass([failingView(refused)]);
  assert.deepEqual(scoped.updates, [], "the review-refusal refresh waits as well");
  assert.deepEqual(refreshes(scoped.rows), []);
  assertWaitRow(disposedRows(scoped.rows).at(-1), scoped.correction, "review scope refusal, light pass");
  assert.deepEqual(scoped.dispatched, [], "no fix round while the record waits");
});

test("W1-T17248 criterion 2: the refresh goes out once main is newer than the correction and the wait spent nothing", async t => {
  const f = fixture(t, { unrelatedAfter: true });
  const posted = reviewPosted();
  f.append(posted);
  f.append(scopeEscalated(f.filedRevision));
  const view = failingView(posted);
  for (let pass = 0; pass < 2; pass++) await f.pass([view]);
  await f.fullPass([view]);
  assert.deepEqual(f.updates, [], "three passes waited");
  assert.deepEqual(attempts(f.rows), [], "a wait writes no refresh attempt");
  assert.deepEqual(f.dispatched, [], "a wait dispatches no fix round");
  assert.equal(f.rows.some(row => row.step === "fix.dispatch"), false);
  assert.equal(disposedRows(f.rows).length, 3);
  for (const row of disposedRows(f.rows)) assertWaitRow(row, f.correction, "each waiting pass");

  // Main's tip 13:52:40Z is newer than the correction. The ops tip is newer still (another task's file at 14:05:19Z):
  // only the record's own newest commit is compared.
  moveMain(f);
  await f.pass([view]);
  assert.deepEqual(f.updates, [`${PR_NUMBER}@d8f0d2ea1`], "the branch is updated once main can show the correction");
  assert.deepEqual(attempts(f.rows).map(row => [row.head_sha, row.main_sha]), [[HEAD, MAIN_MOVED.sha]],
    "the first and only attempt is the refresh that went out");
  assert.deepEqual(refreshes(f.rows).map(row => row.outcome), ["updated"]);
  const released = disposedRows(f.rows).at(-1);
  assert.equal(released?.acted, true, "the refresh acted");
  assert.equal(released?.record_correction_waits_for_main, undefined);
  for (let pass = 0; pass < 2; pass++) await f.pass([view]);
  assert.equal(f.updates.length, 1, "the refresh is made once for this head and record");
  assert.deepEqual(f.dispatched, [], "no fix round was spent before or after it");

  // The review-refusal refresh: waits at the old tip, goes out once main moves; neither the wait nor the full-sweep pass
  // between them spends a fix round.
  const scoped = fixture(t);
  const refused = reviewPosted([{ claim: SCOPE_CLAIM, reason: SCOPE_REASON }]);
  scoped.append(refused);
  const scopedView = failingView(refused);
  await scoped.pass([scopedView]);
  await scoped.fullPass([scopedView]);
  assert.deepEqual([scoped.updates, attempts(scoped.rows), scoped.dispatched], [[], [], []]);
  assertWaitRow(disposedRows(scoped.rows).at(-1), scoped.correction, "the fix lane stands down while the record waits");
  moveMain(scoped);
  await scoped.pass([scopedView]);
  assert.deepEqual(scoped.updates, [`${PR_NUMBER}@d8f0d2ea1`]);
  assert.deepEqual(attempts(scoped.rows).map(row => row.main_sha), [MAIN_MOVED.sha]);
  assert.deepEqual(refreshes(scoped.rows).map(row => [row.outcome, row.main_sha]), [["updated", MAIN_MOVED.sha]]);
  assert.deepEqual(scoped.dispatched, []);
});

test("W1-T17248 criterion 3: an unread commit time or a core plan record leaves the refresh decision as it was", async t => {
  /** The scope-escalation refresh at main's old tip, decided as on origin/main: it goes out and spends its attempt. */
  const refreshedAsBefore = async (label: string, options: Options, prepare: (f: ReturnType<typeof fixture>) => void = () => {}) => {
    const f = fixture(t, options);
    prepare(f);
    const posted = reviewPosted();
    f.append(posted);
    f.append(scopeEscalated(f.filedRevision));
    await f.pass([failingView(posted)]);
    assert.deepEqual(f.updates, [`${PR_NUMBER}@d8f0d2ea1`], `${label}: the refresh goes out`);
    assert.deepEqual(attempts(f.rows).map(row => row.main_sha), [f.state.mainTip], `${label}: one attempt, as on origin/main`);
    assert.deepEqual(refreshes(f.rows).map(row => row.outcome), ["updated"], label);
    const row = disposedRows(f.rows).at(-1);
    assert.equal(row?.acted, true, label);
    assert.match(String(row?.stand_down_reason), /took main into the branch \(updated\)/, label);
    assert.equal(row?.record_correction_waits_for_main, undefined, label);
    return row;
  };
  await refreshedAsBefore("main's tip commit time unread", {}, f => { f.state.main = undefined; });
  const unread = await refreshedAsBefore("the ops checkout does not hold the snapshot's commit",
    { snapshotCommit: () => createHash("sha1").update("an ops commit this checkout never fetched").digest("hex") });
  assert.match(String(unread?.record_correction_unread), /ops checkout/, "the unread record time is named on the row");
  await refreshedAsBefore("a record core's own plan holds", { publicRecord: true });
  await refreshedAsBefore("an unparseable main commit time", {}, f => { f.state.main = { ...MAIN_AT_REFRESH, committedAt: "not a time" }; });
});
