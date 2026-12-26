import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fixSeedRead, prBodyDigest, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const RUN = "fixture-sweep";
const BODY = "## Acceptance\n\n- [ ] The check passes\n  proof: unit test: the check passes";
const COVERAGE = "coverage-shard (1/8)";

function incident(prNumber: number, headSha: string, child: string, at: string, site: string, reason: string) {
  const taskId = `PR-${prNumber}`;
  const pr: OpenPrView = {
    prNumber, headSha, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`,
    headRefName: `garden/fix-fixture-${prNumber}`, body: BODY, reviewState: "success",
    checksState: "red", unmetCriteria: [], priorStrikes: 0, lastActivityAt: at, autoMergeArmed: false,
    redRequiredChecks: [COVERAGE], ciFailures: [{ name: COVERAGE, logTail: "Error: fixture coverage failure" }],
  };
  const seed = { step: "sweep.disposed", task_id: "SWEEP", run_id: "prior-sweep", ts: at,
    pr_number: prNumber, head_sha: headSha, acted: true, disposition: "blocked-fixable" };
  const dispatch = { step: "fix.dispatch", task_id: taskId, pr_number: prNumber, head_sha: headSha,
    run_id: child, mode: "ci-log" };
  const standDown = { step: "fix.stood_down", task_id: taskId, pr_number: prNumber, run_id: child,
    site, reason, read_head_sha: headSha, read_body_sha256: prBodyDigest(BODY) };
  const settled = { step: "run_child.settled", task_id: taskId, run_id: child, outcome: "fulfilled", verdict: "no_pr" };
  const inputs = { headSha, bodySha256: prBodyDigest(BODY) };
  return { pr, seed, dispatch, standDown, settled, inputs };
}

function unreadableDiff() {
  return incident(19731, "682168d", "work-fix-dispatch-PR-19731-1795126594679-79b3", "2026-11-19T22:16:34Z",
    "rung.pr_diff_unreadable", "PR diff unreadable: spawnSync gh ETIMEDOUT");
}

async function sweep(t: TestContext, pr: OpenPrView, rows: Record<string, unknown>[]) {
  const ledger = writeLedger(rows, { scope: t });
  const dispatched: string[] = [];
  const escalated: string[] = [];
  await runSweep([pr], {
    runId: RUN, ledgerPath: ledger.path, now: () => Date.parse(pr.lastActivityAt) + 30 * 60_000,
    dispatchFix: view => { dispatched.push(view.headSha); },
    arm: () => assert.fail("a red PR cannot arm"), close: () => assert.fail("a red PR cannot close"),
    escalate: (_view, reason) => { escalated.push(reason); },
  });
  // ledger-read-intent: live
  const disposition = readLedgerLines(ledger.path).findLast(row => row.step === "sweep.disposed" && row.run_id === RUN);
  assert.ok(disposition, "the pass records a disposition");
  return { dispatched, escalated, disposition };
}

test("W1-T13950 criterion 1: the child that could not read the PR ends its rung when it settles", () => {
  const { pr, seed, dispatch, standDown, settled, inputs } = unreadableDiff();
  for (const failure of [
    standDown,
    { ...standDown, site: "rung.empty_commit_surface", reason: "PR diff unreadable — no surface to stage can be verified: timeout" },
    { ...standDown, site: "rung.pre_dispatch_review", reason: "PR view unreadable: timeout" },
    { ...standDown, site: "rung.scope_authority_unreadable", reason: "scope authority UNKNOWN: history is incomplete" },
  ]) {
    const pending = [seed, dispatch, failure];
    assert.equal(fixSeedRead([...pending, settled], pr, RUN, inputs)?.kind, "ended", failure.reason);
    assert.equal(fixSeedRead(pending, pr, RUN, inputs)?.kind, "live", "the child has yet to settle");
    assert.equal(fixSeedRead([...pending, { ...settled, run_id: "some-other-child" }], pr, RUN, inputs)?.kind,
      "live", "another child cannot settle the rung");
    assert.equal(fixSeedRead([seed, settled, dispatch, failure], pr, RUN, inputs)?.kind, "live",
      "a receipt before the stand-down cannot end it");
    assert.equal(fixSeedRead([...pending, settled, { ...dispatch, run_id: "new-child" }], pr, RUN, inputs)?.kind,
      "live", "a later dispatch supersedes the ended rung");
  }
});

test("W1-T13950 criterion 2: the sweep dispatches once at the same head after the PR diff read failed", async t => {
  const { pr, seed, dispatch, standDown, settled } = unreadableDiff();
  const { dispatched, escalated, disposition } = await sweep(t, pr, [seed, dispatch, standDown, settled]);
  assert.deepEqual(dispatched, [pr.headSha], String(disposition.stand_down_reason));
  assert.deepEqual(escalated, []);
  assert.equal(disposition.acted, true);
  assert.doesNotMatch(String(disposition.stand_down_reason), /fix already dispatched for this head/);
});

test("W1-T13950 criterion 3: a live child dedups and a stand-down on unchanged inputs holds", async t => {
  const { pr, seed, dispatch, standDown, settled, inputs } = unreadableDiff();
  assert.equal(fixSeedRead([seed, dispatch], pr, RUN, inputs)?.kind, "live");
  const live = await sweep(t, pr, [seed, dispatch]);
  assert.deepEqual(live.dispatched, []);
  assert.match(String(live.disposition.stand_down_reason), /fix already dispatched for this head/);

  const unchanged = { ...standDown, site: "rung.empty_review_evidence", reason: "review had no actionable evidence" };
  const rows = [seed, dispatch, unchanged, settled];
  assert.equal(fixSeedRead(rows, pr, RUN, inputs)?.kind, "held");
  const held = await sweep(t, pr, rows);
  assert.deepEqual(held.dispatched, []);
  assert.equal(held.disposition.stand_down_hold, true);
});

test("W1-T13950 criterion 3: an earlier seed's settled child never ends the newest seed's live child", async t => {
  // Each rung: seed1's child stood down and settled, then seed2 dispatched a child that has written nothing yet.
  const early = incident(21072, "701d191", "work-fix-dispatch-PR-21072-1795740995443-2a5e",
    "2026-11-27T01:06:35Z", "rung.scope_authority_unreadable", "scope authority history is incomplete");
  const diff = unreadableDiff();
  for (const [name, { pr, seed, standDown, settled, inputs }, firstRung] of [
    ["no fix.dispatch", early, [early.standDown, early.settled]],
    ["exact-head fix.dispatch", diff, [diff.dispatch, diff.standDown, diff.settled]],
  ] as const) {
    const seed2 = { ...seed, run_id: "later-sweep", ts: "2026-11-30T00:00:00Z" };
    const ended = [seed, ...firstRung];
    assert.equal(fixSeedRead(ended, pr, RUN, inputs)?.kind, "ended", `${name}: seed1's own rung ended`);
    const rows = [...ended, seed2];
    assert.equal(fixSeedRead(rows, pr, RUN, inputs)?.kind ?? "live", "live", `${name}: seed2's child is live`);
    assert.equal(fixSeedRead(rows, pr, RUN)?.kind ?? "live", "live", `${name}: without inputs too`);
    const live = await sweep(t, pr, rows);
    assert.deepEqual(live.dispatched, [], name);
    assert.match(String(live.disposition.stand_down_reason), /fix already dispatched for this head/, name);
    // Once seed2's own child stands down on an unreadable read and settles, that rung ends.
    const child2 = "work-fix-dispatch-PR-" + pr.prNumber + "-1795999999999-ffff";
    const own = [...rows, { ...standDown, run_id: child2 }, { ...settled, run_id: child2 }];
    assert.equal(fixSeedRead(own, pr, RUN, inputs)?.kind, "ended", `${name}: seed2's own child settled`);
  }
});

test("W1-T13950 criterion 4: a settled taskless child can end its seed before writing a dispatch row", async t => {
  const { pr, seed, standDown, settled, inputs } = incident(21072, "701d191", "work-fix-dispatch-PR-21072-1795740995443-2a5e",
    "2026-11-27T01:06:35Z", "rung.scope_authority_unreadable", "scope authority history is incomplete");
  const rows = [seed, standDown, settled];
  assert.equal(fixSeedRead(rows, pr, RUN, inputs)?.kind, "ended");
  const { dispatched, escalated, disposition } = await sweep(t, pr, rows);
  assert.deepEqual(dispatched, [pr.headSha], String(disposition.stand_down_reason));
  assert.deepEqual(escalated, []);
  assert.equal(disposition.acted, true);
  assert.doesNotMatch(String(disposition.stand_down_reason), /fix already dispatched for this head/);
});

/** A daemon boot's adoption census: `children` are adopted rows, each naming the task it adopted. */
function census(boot: string, children: { task_id: string; step?: string }[], counts?: Record<string, number>) {
  const rows = children.map(child => ({ step: "run_child.adopted", run_id: boot, ...child }));
  const adopted = rows.filter(row => row.step === "run_child.adopted").length;
  return [...rows,
    { step: "run_child.adoption_pass", run_id: boot, live: adopted, adopted, unreadable: 0, misidentified: 0, ...counts },
    { step: "daemon.boot", run_id: boot }];
}

function silentChild() {
  // The seed's child died before writing any fix.* or run_child.* row for this task.
  return incident(21072, "701d191", "work-fix-dispatch-PR-21072-1795740995443-2a5e",
    "2026-11-27T01:06:35Z", "rung.scope_authority_unreadable", "scope authority history is incomplete");
}

test("W1-T15837 criterion 1: a later complete boot settles a taskless seed whose child died without writing rows", async t => {
  const { pr, seed } = silentChild();
  const other = { task_id: "W1-T1" };
  for (const rows of [
    [seed, ...census("DAEMON-2", [])],
    [seed, ...census("DAEMON-2", [other])],
  ]) {
    assert.equal(pr.taskId, undefined);
    assert.equal(fixSeedRead(rows, pr, RUN)?.kind, "orphaned");
  }
  const rows = [seed, ...census("DAEMON-2", [other])];
  const { dispatched, disposition } = await sweep(t, pr, rows);
  assert.deepEqual(dispatched, [pr.headSha], String(disposition.stand_down_reason));
  assert.equal(disposition.acted, true);
  const ledger = readLedgerLines(writeLedger([...rows], { scope: t }).path);
  assert.equal(fixSeedRead(ledger, pr, RUN)?.kind, "orphaned");
});

test("W1-T15837 criterion 2: a taskless seed without a later adoption census stays live when its child wrote no rows", async t => {
  const { pr, seed } = silentChild();
  assert.equal(fixSeedRead([seed], pr, RUN)?.kind ?? "live", "live");
  // A boot before the seed, or by the seed's own run, is no later census of its child.
  assert.equal(fixSeedRead([...census("DAEMON-2", []), seed], pr, RUN)?.kind ?? "live", "live", "census predates the seed");
  assert.equal(fixSeedRead([seed, ...census("prior-sweep", [])], pr, RUN)?.kind ?? "live", "live", "the owner's own boot");
  assert.equal(fixSeedRead([seed, { step: "daemon.boot", run_id: "DAEMON-2" }], pr, RUN)?.kind ?? "live", "live",
    "a boot with no adoption pass");
  const live = await sweep(t, pr, [seed]);
  assert.deepEqual(live.dispatched, []);
  assert.match(String(live.disposition.stand_down_reason), /fix already dispatched for this head/);
});

test("W1-T15837 criterion 3: an adopted or uncertain taskless child keeps its seed deduped", async t => {
  const { pr, seed } = silentChild();
  const mine = { task_id: "PR-21072" };
  for (const [name, rows] of [
    ["adopted for this task", [seed, ...census("DAEMON-2", [mine])]],
    ["unreadable for this task", [seed, ...census("DAEMON-2", [{ ...mine, step: "run_child.adoption_unreadable" }],
      { adopted: 0, live: 0, unreadable: 1 })]],
    ["census counts disagree with child rows", [seed, ...census("DAEMON-2", [{ task_id: "W1-T1" }], { adopted: 2, live: 2 })]],
    ["a child row with no identity", [seed, ...census("DAEMON-2", [{ task_id: "" }])]],
    ["adopted after the census", [seed, ...census("DAEMON-2", []), { step: "run_child.adopted", run_id: "DAEMON-2", ...mine }]],
  ] as const) {
    assert.equal(fixSeedRead([...rows], pr, RUN)?.kind ?? "live", "live", name);
  }
  const live = await sweep(t, pr, [seed, ...census("DAEMON-2", [mine])]);
  assert.deepEqual(live.dispatched, []);
  assert.match(String(live.disposition.stand_down_reason), /fix already dispatched for this head/);
});
