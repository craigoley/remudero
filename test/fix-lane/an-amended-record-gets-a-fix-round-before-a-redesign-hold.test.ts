import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { fixCommandHelpers, runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { taskContractRevision } from "#src/lib/escalate.js";
import { NEW_FINDINGS_REDESIGN_REASON, type FixProgressInput, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildFixProgressInputWithHostedProofs, CONTRACT_AMENDED_REFRESH_STEP, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { buildFixRungDispatchArgs, fixCommandHost } from "#test/helpers/run-task-test.js";

// #22622 (W1-T14477), 2026-12-17: its report lacked ledger rows, its record gained them at 02:56Z and the sweep released it
// at 03:00Z. At 03:05Z the judge wrote that the next round is the first to use the amended record, answered
// change-approach with a usable instruction, and that answer held the pull request with no round run.

const TASK = "W1-T14477";
const PR = 22622;
const PR_URL = `https://github.com/o/remudero/pull/${PR}`;
const CLAIM = "the record gives the share of failed calls for each arm";
const APPROACH = "rebuild the table from the staged worker.assignment rows";
const sha = (seed: string) => seed.padEnd(40, "0");
const HEADS = ["b0", "b1", "b2"].map(sha);
const HELD = HEADS[2]!;
const RELEASED = sha("8f62724c");
const AFTER_ROUND = sha("9a41");
const NOW = Date.now();
const MIN = 60_000;
type Row = Record<string, unknown>;

const record = (evidence: string[]) => parseTasksFromYaml([
  `- id: ${TASK}`, "  title: judge call failures", "  repo: remudero", "  depends_on: []", "  type: recon", "  verify: auto", "  risk: low",
  "  status: queued", "  attempts: 0", `  files: [${["docs/forensics/calls.md", ...evidence].join(", ")}]`, "  acceptance:",
  `    - claim: ${JSON.stringify(CLAIM)}`, '      proof: "grep: selection_assignment_id in docs/forensics/calls.md"',
].join("\n") + "\n", "fixture.yaml")[0]!;
const BEFORE = record([]);
const AMENDED = record(["src/lib/draft-routing.ts"]);

const finding = (head: string): Row => ({ step: "review.finding", task_id: TASK, pr_url: PR_URL, head_sha: head,
  finding_id: `gap@${head}`, lineage_key: `gap-${head.slice(0, 8)}`, category: "evidence", severity: "high" });
const round = (id: number, from: string, to: string): Row[] => {
  const common = { task_id: TASK, lane: "sweep-fix", pr_number: PR, repair_pr_url: PR_URL, head_sha: from, round_id: `work-fix-${PR}:${id}` };
  return [
    { ...common, step: "fix.dispatch", mode: "reviewer-unmet", strike: 1, unmet_claims: [CLAIM], ci_failures: [], diff_digest: `digest-${id}` },
    { ...common, step: "fix.done", pushed_head_sha: to, fix_outcome: "FIXED", subtype: "success" },
    finding(to),
  ];
};

const view = (headSha: string, priorStrikes: number): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha, checksState: "green", reviewState: "failure",
  unmetCriteria: [{ claim: CLAIM, proof: "grep: selection_assignment_id in docs/forensics/calls.md", met: false, reason: "no table",
    proof_exec: "executed_fail" }],
  priorStrikes, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
});

const changeApproach: FixProgressJudge = async () => ({ verdict: "change-approach", approach: APPROACH, reason: "the rows are staged now" });
const escalate: FixProgressJudge = async () => ({ verdict: "escalate", loop: "missing-input", reason: "only a person can decide this" });

/** Two rounds on the old record, the hold that follows, and the sweep's own release when the record is amended. */
async function heldThenAmended(priorStrikes: number, { amended = true } = {}) {
  let clock = NOW - 300 * MIN;
  const rows: Row[] = [];
  const add = (more: Row[]) => { for (const row of more) rows.push({ ts: new Date(clock += 1000).toISOString(), host: "h", run_id: "DAEMON-1", ...row }); };
  add([finding(HEADS[0]!), ...round(0, HEADS[0]!, HEADS[1]!), ...round(1, HEADS[1]!, HELD)]);
  const judged: FixProgressInput[] = [];
  const dispatched: Array<{ head: string; approach: string | undefined }> = [];
  const escalated: string[] = [];
  const state = { task: BEFORE, judge: changeApproach };
  const deps: SweepDeps = {
    ledgerPath: "/unused/amended-record-round", runId: "DAEMON-1", now: () => NOW, readLedger: () => rows,
    appendLine: (_path, row) => add([row]),
    readTaskContractRevision: () => taskContractRevision(state.task),
    fixProgressJudge: async input => { judged.push(input); return state.judge(input); },
    updateBranch: async () => "updated" as const,
    arm: () => {}, close: () => {}, escalate: (_pr, reason) => { escalated.push(reason); },
    dispatchFix: (pr, evidence) => { dispatched.push({ head: pr.headSha, approach: evidence.progressApproach }); },
  };
  const pass = (head: string) => runSweep([view(head, priorStrikes)], deps, DEFAULT_SWEEP_POLICY);
  const lastDisposition = () => rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR);
  await pass(HELD);
  assert.equal(lastDisposition()?.disposition, "refused-escalate", "two rounds of new findings hold the old record");
  if (amended) state.task = AMENDED;
  await pass(HELD);
  assert.equal(rows.some(row => row.step === CONTRACT_AMENDED_REFRESH_STEP && row.outcome === "updated"), amended);
  assert.equal(dispatched.length, 0);
  return { rows, judged, dispatched, escalated, state, add, pass, lastDisposition };
}

describe("an amended record gets one fix round before a redesign answer can hold its pull request", () => {
  for (const strikes of [1, DEFAULT_SWEEP_POLICY.strikeCap]) {
    test(`W1-T17185 criterion 1: a released head gets its round with the judge's approach after ${strikes} strike(s)`, async () => {
      const f = await heldThenAmended(strikes);
      await f.pass(RELEASED);
      assert.equal(f.judged.at(-1)?.headSha, RELEASED);
      assert.equal(f.judged.at(-1)?.signals.newFindingRounds, 2);
      assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, 2);
      assert.deepEqual(f.dispatched, [{ head: RELEASED, approach: APPROACH }]);
      assert.notEqual(f.lastDisposition()?.disposition, "refused-escalate");
    });
  }

  test("W1-T17185 criterion 1: an operator-requested fix on a released head starts its round too", async () => {
    const f = await heldThenAmended(1);
    const { routeFix } = fixCommandHelpers(fixCommandHost());
    const sent: Array<string | undefined> = [];
    const outcome = await routeFix("OPEN", view(RELEASED, 1), {
      dispatchFix: async (_pr, evidence) => { sent.push(evidence.progressApproach); },
      escalate: async () => assert.fail("a change-approach answer escalates nothing"),
      ledgerLines: () => f.rows, fixProgressJudge: changeApproach, log: () => {},
    });
    assert.deepEqual(sent, [APPROACH], JSON.stringify(outcome));
  });

  for (const strikes of [1, DEFAULT_SWEEP_POLICY.strikeCap]) {
    test(`W1-T17185 criterion 2: after one round on the amended record the same answer holds again, ${strikes} strike(s)`, async () => {
      const f = await heldThenAmended(strikes);
      await f.pass(RELEASED);
      assert.equal(f.dispatched.length, 1, "the first round on the amended record ran");
      f.add(round(2, RELEASED, AFTER_ROUND));
      await f.pass(AFTER_ROUND);
      assert.equal(f.judged.at(-1)?.headSha, AFTER_ROUND);
      assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, undefined);
      assert.equal(f.dispatched.length, 1, "no second round");
      assert.equal(f.lastDisposition()?.head_sha, AFTER_ROUND);
      assert.equal(f.lastDisposition()?.disposition, "refused-escalate");
      assert.ok(String(f.lastDisposition()?.reason).startsWith(`${NEW_FINDINGS_REDESIGN_REASON} — 3 round(s)`));
    });
  }

  test("W1-T17185 criterion 3: a new head whose record was never amended is held as before", async () => {
    const f = await heldThenAmended(1, { amended: false });
    await f.pass(RELEASED);
    assert.equal(f.judged.at(-1)?.headSha, RELEASED);
    assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, undefined);
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.lastDisposition()?.disposition, "refused-escalate");
    assert.ok(String(f.lastDisposition()?.reason).startsWith(`${NEW_FINDINGS_REDESIGN_REASON} — 2 round(s)`));
  });

  test("W1-T17185 criterion 3: an escalate answer still stops a released head", async () => {
    const f = await heldThenAmended(1);
    f.state.judge = escalate;
    await f.pass(RELEASED);
    assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, 2);
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.escalated.length, 1);
    assert.match(f.escalated[0]!, /missing-input/);
  });
});

// #26265 (W1-T12170), 2027-01-02: the record was corrected between the judge's last answer and the end of the round it started.
// No hold stood then, so the sweep released nothing, and the next change-approach answer held the pull request with the corrected
// record never tried.

type Judged = { revision?: string; adopted?: boolean };
const OLD: Judged = { revision: taskContractRevision(BEFORE) };
const NEW: Judged = { revision: taskContractRevision(AMENDED) };

/** Two rounds, each judged under the given revision before its dispatch, and a sweep that now reads `current`. */
function judgedRounds(judgedUnder: [Judged, Judged], current: typeof BEFORE | undefined) {
  let clock = NOW - 300 * MIN;
  const rows: Row[] = [];
  const add = (more: Row[]) => { for (const row of more) rows.push({ ts: new Date(clock += 1000).toISOString(), host: "h", run_id: "DAEMON-1", ...row }); };
  add([finding(HEADS[0]!)]);
  for (const [i, { revision, adopted }] of judgedUnder.entries()) {
    add([{ step: "fix.progress_judged", task_id: TASK, pr_number: PR, head_sha: HEADS[i], site: "fix-strike", verdict: "continue", reason: "go on",
      ...(revision === undefined ? {} : { contract_revision: revision }) }]);
    if (adopted) add([{ step: "fix.scope_amendment", outcome: "amendment_merged", task_id: TASK, pr_number: PR, head_sha: HEADS[i], amendment_number: 22700 }]);
    const [dispatched, done, found] = round(i, HEADS[i]!, HEADS[i + 1]!);
    // The round's last row already carries the record's newest revision, as a scope-moved round's does. It is not what the round read.
    add([dispatched!, { ...done, contract_revision: taskContractRevision(AMENDED) }, found!]);
  }
  const judged: FixProgressInput[] = [];
  const dispatched: Array<{ head: string; approach: string | undefined }> = [];
  const readTaskContractRevision = () => current && taskContractRevision(current);
  const judge: FixProgressJudge = async input => { judged.push(input); return changeApproach(input); };
  const deps: SweepDeps = {
    ledgerPath: "/unused/corrected-during-a-round", runId: "DAEMON-1", now: () => NOW, readLedger: () => rows, appendLine: (_path, row) => add([row]),
    readTaskContractRevision, fixProgressJudge: judge, updateBranch: async () => "updated" as const,
    arm: () => {}, close: () => {}, escalate: () => assert.fail("nobody is asked"),
    dispatchFix: (pr, evidence) => { dispatched.push({ head: pr.headSha, approach: evidence.progressApproach }); },
  };
  return { rows, judged, dispatched, judge, readTaskContractRevision, add,
    passView: (pr: OpenPrView) => runSweep([pr], deps, DEFAULT_SWEEP_POLICY),
    pass: (head: string, priorStrikes: number) => runSweep([view(head, priorStrikes)], deps, DEFAULT_SWEEP_POLICY),
    disposition: () => rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR)?.disposition };
}

const requested = async (f: ReturnType<typeof judgedRounds>, readTaskContractRevision: SweepDeps["readTaskContractRevision"]) => {
  const sent: Array<string | undefined> = [];
  const logged: string[] = [];
  const outcome = await fixCommandHelpers(fixCommandHost()).routeFix("OPEN", view(HELD, 1), {
    dispatchFix: async (_pr, evidence) => { sent.push(evidence.progressApproach); }, escalate: async () => assert.fail("nobody is asked"),
    ledgerLines: () => f.rows, fixProgressJudge: f.judge, log: (step) => { logged.push(step); }, readTaskContractRevision,
  });
  return { sent, logged, outcome };
};

describe("a record corrected while a fix round runs gets one round before a redesign answer can hold its pull request", () => {
  for (const strikes of [1, DEFAULT_SWEEP_POLICY.strikeCap]) {
    test(`W1-T20804 criterion 1: a record corrected while the last round ran gets its round, ${strikes} strike(s)`, async () => {
      const f = judgedRounds([OLD, OLD], AMENDED);
      await f.pass(HELD, strikes);
      assert.equal(f.judged.at(-1)?.signals.newFindingRounds, 2);
      assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, 2);
      assert.deepEqual(f.dispatched, [{ head: HELD, approach: APPROACH }]);
      assert.notEqual(f.disposition(), "refused-escalate");
      // That round read the corrected record, so the same answer after it is a hold again.
      f.add(round(2, HELD, AFTER_ROUND));
      await f.pass(AFTER_ROUND, strikes);
      assert.equal(f.dispatched.length, 1, "one round for one correction");
      assert.equal(f.disposition(), "refused-escalate");
    });
  }

  test("W1-T20804 criterion 2: an operator-requested fix after such a correction starts its round", async () => {
    const f = judgedRounds([OLD, OLD], AMENDED);
    const { sent, outcome } = await requested(f, f.readTaskContractRevision);
    assert.deepEqual(sent, [APPROACH], JSON.stringify(outcome));
  });

  test("W1-T20804 criterion 3: a round on the current revision is followed by the hold", async () => {
    for (const strikes of [1, DEFAULT_SWEEP_POLICY.strikeCap]) {
      const f = judgedRounds([OLD, NEW], AMENDED);
      await f.pass(HELD, strikes);
      assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, undefined);
      assert.deepEqual(f.dispatched, []);
      assert.equal(f.disposition(), "refused-escalate");
    }
  });

  test("W1-T20804 criterion 4: an unknown revision leaves the hold as it is", async () => {
    // A judgment that named no revision, a record that cannot be read now, and a round that took its amendment in after it was judged.
    for (const [why, rounds, current] of [
      ["the round's revision", [OLD, {}], AMENDED], ["the current revision", [OLD, OLD], undefined],
      ["an amendment adopted before the dispatch", [OLD, { ...OLD, adopted: true }], AMENDED],
    ] as Array<[string, [Judged, Judged], typeof BEFORE | undefined]>) {
      const f = judgedRounds(rounds, current);
      await f.pass(HELD, 1);
      assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, undefined, why);
      assert.deepEqual(f.dispatched, [], why);
      assert.equal(f.disposition(), "refused-escalate", why);
    }
  });

  test("a requested fix whose record cannot be read says so and holds", async () => {
    const f = judgedRounds([OLD, OLD], AMENDED);
    const { sent, logged, outcome } = await requested(f, () => { throw new Error("plan unreadable"); });
    assert.deepEqual(sent, [], JSON.stringify(outcome));
    assert.ok(logged.includes("sweep.progress_contract_unreadable"), logged.join());
  });

  test("the repair loop's own judge is told of a record corrected while its last round ran", async (t) => {
    const { dir, git } = gitRepo({ scope: t, kind: "corrected-record" });
    const head = git("rev-parse", "HEAD");
    for (const [task, expected] of [[AMENDED, 2], [BEFORE, undefined]] as const) {
      const rows = judgedRounds([OLD, OLD], task).rows.map<Row>(row => ({ ...row, head_sha: row.head_sha === HELD ? head : row.head_sha,
        ...(row.pushed_head_sha === HELD ? { pushed_head_sha: head } : {}) }));
      const ledgerPath = join(dir, `${expected ?? "unchanged"}.ndjson`);
      writeFileSync(ledgerPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
      const pr = view(head, 2);
      const args = buildFixRungDispatchArgs({
        task, runId: "corrected-record", prUrl: PR_URL, branch: `run-${TASK}-1795967766352`, worktreePath: dir, mount,
        settingsFile: join(dir, "settings.json"), config: { root: dir } as Config, budgetUsd: 5, strikeCap: 3,
        evidence: { unmetCriteria: pr.unmetCriteria }, pr, reviewBase: { owner: "o", repo: "remudero", headCheckoutDir: dir, reviewerMount: mount },
      });
      const told: Array<number | undefined> = [];
      await runFixRung({ ...args,
        resumeCi: { handoff: { roundId: "round-1", headSha: head, priorHeadSha: HEADS[1]!, strikes: 2, retriggers: 0, mode: "review" }, state: "green" },
        beginCiWaitResume: async () => undefined,
        deps: {
          ledgerPath, ledgerLines: () => rows, log: () => {}, account: result => result, say: () => {},
          // Its answer ends the loop here, before a worker is asked for.
          fixProgressJudge: async input => { told.push(input.signals.recordAmendedAfterRounds); throw new Error("no answer"); },
          readLiveState: async () => ({ ok: true, state: "OPEN" }), runReview: async () => args.initialReview, fetchPrBody: async () => "body",
          issues: { listOpen: () => [], create: () => assert.fail("nobody is asked"), comment: () => {}, closeWithComment: () => {} },
          spawn: async () => assert.fail("no worker starts"), push: () => assert.fail("nothing is pushed"),
          waitForCiGreen: async () => assert.fail("nothing waits for CI"),
        },
      }, fixCommandHost());
      assert.ok(told.length > 0, "the judge was asked");
      assert.ok(told.every(count => count === expected), `${told.join()} for ${expected}`);
    }
  });

  test("a capped review's stale proof gets its round on the corrected record too", async () => {
    for (const [current, rounds] of [[AMENDED, 1], [BEFORE, 0]] as const) {
      const f = judgedRounds([OLD, OLD], current);
      f.add([{ step: "review.posted", task_id: TASK, pr_url: PR_URL, head_sha: HELD, state: "success", capped: true,
        decision_verdict: { state: "success", capped: true, criteria: [{ ...view(HELD, 1).unmetCriteria[0]!, met: true, proof_exec: "executed_stale" }] } }]);
      await f.passView({ ...view(HELD, DEFAULT_SWEEP_POLICY.strikeCap + 1), reviewState: "success", unmetCriteria: [] });
      assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, rounds ? 2 : undefined);
      assert.equal(f.dispatched.length, rounds);
    }
  });

  test("the rounds of a corrected record are counted from the archive when the live ledger no longer holds their judgments", async () => {
    const { rows } = judgedRounds([OLD, OLD], AMENDED);
    const facts = { taskId: TASK, prNumber: PR, headSha: HELD, currentRed: [`review:${CLAIM}`], contractRevision: taskContractRevision(AMENDED),
      ledger: rows.slice(-3) };
    const read = async (archive: Row[]) => (await buildFixProgressInputWithHostedProofs(facts, undefined,
      async () => ({ ok: true, rows: archive }) as never)).signals.recordAmendedAfterRounds;
    assert.equal(await read(rows), 2);
    assert.equal(await read(rows.filter(row => row.step !== "fix.progress_judged")), undefined, "without them the revision is unknown");
  });
});
