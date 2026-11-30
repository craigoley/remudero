import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { runFixRung as runFixRungFromModule } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { parseProofAmendmentProposal } from "#src/lib/proof-amendment.js";
import * as sweep from "#src/lib/sweep.js";
import type { OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { archiveWorkerTranscript, buildFixRungDispatchArgs, fixCommandHost, runFixRung } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const taskId = "W1-T15286";
const prNumber = 15286;
const prUrl = `https://github.com/o/r/pull/${prNumber}`;
const branch = `run-${taskId}-1795967766352`;
const conflict = { files: [{ path: "src/example.ts", oursDeleted: 0, theirsDeleted: 0 }], oursLog: "ours", theirsLog: "theirs" };

function fixture(t: TestContext, planLane = false) {
  const repo = gitRepo({ scope: t, kind: "fix-ci-handoff" });
  const dir = repo.dir;
  const checkout = dir;
  const initialHead = repo.git("rev-parse", "HEAD");
  repo.git("-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "fixed");
  const pushedHead = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-q", "--detach", initialHead);
  const rows: Record<string, unknown>[] = [];
  const ledgerPath = join(dir, "ledger.ndjson");
  const log = (step: string, fields?: Record<string, unknown>) =>
    void rows.push({ step, task_id: taskId, run_id: "fix-child", ts: new Date().toISOString(), ...fields });
  const headRefName = planLane ? "run-PLAN-fix-1795967766352" : branch;
  const identity = { prNumber, taskId: planLane ? undefined : taskId };
  const fixTask = sweep.fixRungTaskFor({ tasks: [], byId: new Map() }, identity, undefined, headRefName).task;
  const view = (headSha: string, checksState: OpenPrView["checksState"]): OpenPrView => ({
    ...identity, prUrl, headSha, headRefName, checksState, reviewState: "none",
    unmetCriteria: [], priorStrikes: 0, mergeState: "clean", autoMergeArmed: false, lastActivityAt: new Date().toISOString(),
  });
  const mounts = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
  const args = (head: string, worktreePath: string) => buildFixRungDispatchArgs({
    task: fixTask, runId: "fix-child", prUrl, branch: headRefName, worktreePath, mount: mounts,
    config: { root: dir } as Config, budgetUsd: 5, strikeCap: 3, settingsFile: join(dir, "settings.json"),
    evidence: { unmetCriteria: [], ...(head === initialHead ? { mergeConflict: conflict } : {}) },
    pr: { headSha: head }, reviewBase: { owner: "o", repo: "r", headCheckoutDir: worktreePath, reviewerMount: mounts },
  });
  let spawns = 0, pushes = 0, polls = 0, reviews = 0;
  const minedHeads: Array<string | undefined> = [];
  const rungDeps: Parameters<typeof runFixRung>[0]["deps"] = {
    fixProgressJudge: async () => ({ verdict: "continue", reason: "permit the fixture round" }),
    spawn: async () => {
      spawns++;
      repo.git("checkout", "-q", "--detach", pushedHead);
      return {
        sessionId: "session", costUsd: 0, numTurns: 1, text: "REPORT\nfixed\nFIX_OUTCOME: FIXED\nPR_URL: (unchanged)",
        blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
        model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false,
      };
    },
    push: () => { pushes++; return { fixRoundPushedHead: pushedHead }; },
    readRemoteBranchHead: async () => pushedHead,
    readHeadShaForProvenance: () => pushedHead,
    waitForCiGreen: async () => { polls++; assert.fail("a child with a landed head should hand off without polling"); },
    fetchPrBody: async () => "Current PR body",
    runReview: async (input) => {
      reviews++;
      assert.equal(input.prUrl, prUrl);
      assert.equal(input.task.id, fixTask.id);
      assert.equal(input.report, "Current PR body");
      assert.match(input.implementationReport ?? "", /FIX_OUTCOME: FIXED/);
      return { ...args(pushedHead, checkout).initialReview, state: "success", headSha: pushedHead };
    },
    issues: { listOpen: () => [], create: () => assert.fail("unexpected escalation"), comment: () => {}, closeWithComment: () => {} },
    ledgerPath, ledgerLines: () => rows, log, say: () => {}, account: (result) => result,
    readLiveState: async () => ({ ok: true, state: "OPEN" }),
  };
  const handOff = async () => {
    const pr = view(initialHead, "red");
    await sweep.runFixDispatchChild({ envelope: sweep.buildFixDispatchEnvelope(pr, { unmetCriteria: [], mergeConflict: conflict }, {
      decidedAtMs: Date.now(), fixKey: `${taskId}@${initialHead}`,
    }) }, {
      readLivePr: async () => ({ state: "OPEN", headSha: initialHead }),
      readTask: () => ({ found: true, retired: false, merged: false }), hold: () => undefined,
      claimFixAdmission: () => ({ admitted: true }), log,
      dispatcher: () => ({
        dispatchFix: async (_pr, _evidence, _onPhase, control) => {
          const outcome = await runFixRung({ ...args(initialHead, checkout),
            handOffCiWait: control?.handOffCiWait, deps: rungDeps });
          assert.equal(outcome.outcome, "handed_off");
          return true;
        },
      }),
    });
  };
  const pass = async (pr: OpenPrView, runId: string, overrides: Partial<SweepDeps> = {}) => {
    const deps: SweepDeps = {
      runId, ledgerPath, log, readLedger: () => [...rows], appendLine: (_path, row) => log(row.step, row),
      arm: () => {}, close: () => {}, escalate: () => {},
      dispatchFix: async (candidate, evidence) => {
        const resumeCi = evidence.resumeCi;
        assert.ok(resumeCi);
        const red = candidate.checksState === "red";
        const outcome = await runFixRungFromModule({ ...args(candidate.headSha, checkout), resumeCi,
          beginCiWaitResume: async () => {
            assert.equal(sweep.consumeFixCiHandoff(candidate, resumeCi, rows, log), true);
            return undefined;
          },
          deps: red ? {
          ...rungDeps,
          fetchCiFailures: async (_prUrl, sha) => {
            minedHeads.push(sha);
            return [{ name: "ci-gate", logTail: "required check failed" }];
          },
          readLiveState: async () => ({ ok: true, state: "CLOSED" }),
        } : rungDeps }, fixCommandHost());
        assert.equal(outcome.outcome, red ? "stood_down" : "fixed");
        return true;
      },
      ...overrides,
    };
    return sweep.runSweep([pr], deps);
  };
  return { handOff, pass, view, rows, log, args, rungDeps, checkout, initialHead, pushedHead, minedHeads, counts: () => ({ spawns, pushes, polls, reviews }) };
}

test("test/fix-lane/a-fix-child-waiting-on-ci-exits-and-its-round-resumes-when-ci-settles.test.ts: the pushed child hands off without polling", async (t) => {
  const f = fixture(t);
  await f.handOff();
  assert.deepEqual(f.counts(), { spawns: 1, pushes: 1, polls: 0, reviews: 0 });
  const rows = f.rows.filter(row => row.step === "fix.ci_wait_handoff");
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.task_id, rows[0]!.pr_number, rows[0]!.pr_url, rows[0]!.head_sha],
    [taskId, prNumber, prUrl, f.pushedHead]);
});

test("W1-T15286 criterion 2: the sweep continues the recorded round when that head settles", async (t) => {
  const f = fixture(t);
  await f.handOff();
  await f.pass(f.view(f.pushedHead, "pending"), "pending");
  await f.pass({ ...f.view(f.pushedHead, "red"), pendingRequiredChecks: ["ci-gate"] }, "early-red");
  assert.equal(f.rows.filter(row => row.step === "fix.live_round_resumed").length, 0);
  await f.pass(f.view(f.pushedHead, "green"), "settled");
  const handed = f.rows.find(row => row.step === "fix.ci_wait_handoff");
  const resumed = f.rows.find(row => row.step === "fix.live_round_resumed");
  assert.ok(handed && resumed);
  for (const field of ["round_id", "task_id", "pr_number", "pr_url", "head_sha"]) {
    assert.equal(resumed[field], handed[field], field);
  }
  assert.deepEqual(f.counts(), { spawns: 1, pushes: 1, polls: 0, reviews: 1 });
  const moved = fixture(t);
  await moved.handOff();
  await moved.pass(moved.view("b2".repeat(20), "green"), "moved");
  assert.equal(moved.rows.some(row => row.step === "fix.live_round_resumed"), false);
  assert.equal(moved.counts().reviews, 0);

  const red = fixture(t);
  await red.handOff();
  await red.pass(red.view(red.pushedHead, "red"), "settled-red");
  assert.deepEqual(red.minedHeads, [red.pushedHead]);
  assert.equal(red.rows.find(row => row.step === "fix.live_round_resumed")?.ci, "red");
  assert.deepEqual(red.counts(), { spawns: 1, pushes: 1, polls: 0, reviews: 0 });
});

test("W1-T15286 criterion 2: a failed rung preflight leaves the handoff for the next sweep", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const pr = f.view(f.pushedHead, "green");
  const row = f.rows.find(entry => entry.step === "fix.ci_wait_handoff");
  assert.ok(row);
  const resumeCi = { handoff: row.handoff as sweep.FixCiWaitHandoff, state: "green" as const };
  const outcome = await runFixRung({
    ...f.args(f.pushedHead, f.checkout),
    resumeCi,
    beginCiWaitResume: async () => assert.fail("a rung with unreadable diff must preserve the handoff"),
    deps: {
      ...f.rungDeps,
      fetchPrDiffFiles: async () => { throw new Error("diff read unavailable"); },
    },
  });
  assert.equal(outcome.outcome, "stood_down");
  assert.match(outcome.reason ?? "", /diff read unavailable/);
  const refused = await runFixRung({
    ...f.args(f.pushedHead, f.checkout), resumeCi,
    beginCiWaitResume: async () => "head changed before resuming",
    deps: f.rungDeps,
  });
  assert.equal(refused.outcome, "stood_down");
  assert.equal(refused.reason, "head changed before resuming");
  assert.equal(refused.strikes, 0);
  assert.equal(f.counts().reviews, 0);
  assert.equal(f.rows.some(entry => entry.step === "fix.live_round_resumed"), false);
  await f.pass(pr, "retry-after-diff-read");
  assert.equal(f.counts().reviews, 1);
});

test("W1-T15286 criterion 2: a handed-off head can requeue a job pinned by a concluded run", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const pending = f.view(f.pushedHead, "pending");
  const requeued: unknown[] = [];
  await f.pass({
    ...pending,
    workflowRuns: [{ conclusion: "success", jobs: [{ status: "queued", name: "ci-gate", id: "12345" }] }],
  }, "stalled", {
    requeueCheck: (pr, job) => {
      assert.equal(pr.headSha, f.pushedHead);
      requeued.push(job);
      return true;
    },
    escalate: () => assert.fail("the first observation should requeue the pinned job"),
  });
  assert.deepEqual(requeued, [{ name: "ci-gate", jobId: "12345" }]);
  assert.equal(f.rows.some(row => row.step === "fix.live_round_resumed"), false);
  await f.pass({ ...pending, checksState: "green" }, "requeued-and-settled");
  await f.pass({ ...pending, checksState: "green" }, "requeue-already-resumed");
  assert.equal(f.rows.filter(row => row.step === "fix.live_round_resumed").length, 1);
  assert.equal(f.counts().reviews, 1);
});

test("W1-T15286 criterion 2: missing CI can re-push a handed-off head without resuming the old round", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const now = Date.now();
  const movedHead = "ab".repeat(20);
  const repushed: string[] = [];
  await f.pass({
    ...f.view(f.pushedHead, "none"),
    lastActivityAt: new Date(now - 60 * 60_000).toISOString(),
  }, "absent", {
    now: () => now,
    repushAbsent: async (pr) => {
      repushed.push(pr.headSha);
      return movedHead;
    },
    escalate: () => assert.fail("absent checks should first take the bounded re-push"),
  });
  assert.deepEqual(repushed, [f.pushedHead]);
  await f.pass(f.view(movedHead, "green"), "repushed-head-settled");
  assert.equal(f.rows.some(row => row.step === "fix.live_round_resumed"), false);
  assert.equal(f.counts().reviews, 0);
});

test("W1-T15286 criterion 2: overdue CI can escalate and keep the handoff available", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const now = Date.now();
  const pending = f.view(f.pushedHead, "pending");
  const escalated: string[] = [];
  await f.pass({
    ...pending,
    checksPendingSince: new Date(now - 24 * 60 * 60_000).toISOString(),
  }, "overdue", {
    now: () => now,
    escalate: (_pr, reason) => { escalated.push(reason); },
  });
  assert.equal(escalated.length, 1);
  assert.match(escalated[0]!, /stale-pending/);
  assert.equal(f.rows.some(row => row.step === "fix.live_round_resumed"), false);
  await f.pass({ ...pending, checksState: "green" }, "overdue-and-settled");
  assert.equal(f.counts().reviews, 1);
});

test("W1-T15286 criterion 2: a concluded red CI gate can be repaired with a required check still absent", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const red = {
    ...f.view(f.pushedHead, "red"),
    redRequiredChecks: ["ci-gate"],
    pendingRequiredChecks: ["coverage-ratchet"],
  };
  const dispatched: string[] = [];
  await f.pass(red, "red-gate-with-missing-check", {
    dispatchFix: (pr, evidence) => {
      assert.equal(evidence.resumeCi, undefined);
      dispatched.push(pr.headSha);
      return true;
    },
  });
  assert.deepEqual(dispatched, [f.pushedHead]);
  assert.equal(f.rows.some(row => row.step === "fix.live_round_resumed"), false);
  await f.pass(f.view(f.pushedHead, "green"), "red-gate-recovered");
  assert.equal(f.rows.filter(row => row.step === "fix.live_round_resumed").length, 1);
});

test("W1-T15286 criterion 2: a red child check waits for its gate until the ordinary CI ceiling", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const now = Date.now();
  const red = {
    ...f.view(f.pushedHead, "red"),
    redRequiredChecks: ["coverage-ratchet"],
    pendingRequiredChecks: ["ci-gate"],
    checksPendingSince: new Date(now).toISOString(),
  };
  const dispatched: string[] = [];
  const repair: Partial<SweepDeps> = {
    dispatchFix: (pr, evidence) => {
      assert.equal(evidence.resumeCi, undefined);
      dispatched.push(pr.headSha);
      return true;
    },
  };
  await f.pass(red, "red-child-with-live-gate", { ...repair, now: () => now });
  assert.deepEqual(dispatched, []);
  await f.pass(red, "red-child-with-overdue-gate", {
    ...repair,
    now: () => now + sweep.DEFAULT_SWEEP_POLICY.pendingCeilingMinutes * 60_000,
  });
  assert.deepEqual(dispatched, [f.pushedHead]);
  assert.equal(f.rows.some(row => row.step === "fix.live_round_resumed"), false);
});

test("W1-T15286 criterion 2: another PR merging the task closes a handed-off PR", async (t) => {
  for (const checksState of ["pending", "green"] as const) {
    const f = fixture(t);
    await f.handOff();
    const stale = { ...f.view(f.pushedHead, checksState), taskMergedBy: prNumber + 1 };
    const closed: number[] = [];
    const close: SweepDeps["close"] = (pr) => { closed.push(pr.prNumber); };
    await f.pass(stale, "another-pr-merged", { close });
    await f.pass(stale, "already-closed", { close });
    assert.deepEqual(closed, [stale.prNumber]);
    assert.equal(f.rows.some(row => row.step === "fix.live_round_resumed"), false);
    assert.equal(f.counts().reviews, 0);
  }
});

test("W1-T15286 criterion 2: resuming a mergeable head does not deduplicate its later arm", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const green = { ...f.view(f.pushedHead, "green"), reviewState: "success" as const };
  const armed: number[] = [];
  const arm: SweepDeps["arm"] = (pr) => { armed.push(pr.prNumber); };
  await f.pass(green, "settled-and-reviewed", { arm });
  assert.deepEqual(armed, []);
  assert.equal(f.rows.filter(row => row.step === "fix.live_round_resumed").length, 1);
  f.log("review.posted", { pr_url: green.prUrl, head_sha: green.headSha,
    state: "success", capped: false, plan_only: false, proof_exec: ["executed_pass"] });
  await f.pass(green, "mergeable-after-resume", { arm });
  assert.deepEqual(armed, [green.prNumber]);
});

test("a resumed child reports an unstarted round when its checked-out head does not match", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const row = f.rows.find(entry => entry.step === "fix.ci_wait_handoff");
  assert.ok(row);
  const handoff = row.handoff as sweep.FixCiWaitHandoff;
  const pr = f.view(f.pushedHead, "green");
  const envelope = sweep.buildFixDispatchEnvelope(pr, {
    unmetCriteria: [], resumeCi: { handoff, state: "green" },
  }, { fixKey: `${taskId}@${f.pushedHead}`, decidedAtMs: Date.now() });
  await assert.rejects(sweep.runFixDispatchChild({ envelope }, {
    readLivePr: async () => ({ state: "OPEN", headSha: f.pushedHead }),
    readTask: () => ({ found: true, retired: false, merged: false }), hold: () => undefined,
    log: f.log, claimFixAdmission: () => ({ admitted: true }),
    dispatcher: () => ({
      dispatchFix: async () => ({ roundNotRun: true, reason: "CI handoff checkout does not contain the handed-off head" }),
    }),
  }), /fix dispatch refused: no fix round ran: CI handoff checkout does not contain the handed-off head/);
  assert.equal(f.rows.some(entry => entry.step === "fix.live_round_resumed"), false);
  await f.pass(pr, "retry");
  assert.equal(f.counts().reviews, 1);
});

test("a settled handoff waits for host admission before it detaches", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const pr = f.view(f.pushedHead, "green");
  await f.pass(pr, "capacity-held", {
    claimFixAdmission: () => ({ admitted: false as const, reason: "fixture host is full" }),
  });
  assert.equal(f.counts().reviews, 0);
  assert.equal(f.rows.some(row => row.step === "fix.live_round_resumed"), false);
  await f.pass(pr, "dispatch-failed", {
    dispatchFix: async () => { throw new Error("fixture dispatch failed before consuming the handoff"); },
  });
  assert.equal(f.rows.findLast(row => row.step === "sweep.fix.dispatch_failed")?.error,
    "Error: fixture dispatch failed before consuming the handoff");
  await f.pass(pr, "capacity-restored", {
    detachFixWait: true,
    claimFixAdmission: () => ({ admitted: true as const }),
  });
  await sweep.drainDetachedSweepActions();
  assert.equal(f.counts().reviews, 1);
});

test("W1-T15286 criterion 2: a taskless plan PR resumes its lane's handoff once", async (t) => {
  const f = fixture(t, true);
  await f.handOff();
  const handed = f.rows.find(row => row.step === "fix.ci_wait_handoff");
  assert.equal(handed?.task_id, "PLAN-fix");
  const pr = f.view(f.pushedHead, "green");
  assert.equal(pr.taskId, undefined);
  await f.pass({ ...pr, prNumber: prNumber + 1, prUrl: `${prUrl}0` }, "another-plan-pr");
  assert.equal(f.counts().reviews, 0);
  await f.pass(pr, "plan-settled");
  await f.pass(pr, "plan-already-resumed");
  const resumes = f.rows.filter(row => row.step === "fix.live_round_resumed");
  assert.equal(resumes.length, 1);
  for (const field of ["round_id", "task_id", "pr_number", "pr_url", "head_sha"]) {
    assert.equal(resumes[0]?.[field], handed?.[field], field);
  }
  assert.equal(f.counts().reviews, 1);
});

test("a concurrent sweep defers while a resume holds the in-process task claim", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const pr = f.view(f.pushedHead, "green");
  let signalBegan!: () => void;
  let signalRelease!: () => void;
  const began = new Promise<void>(resolve => { signalBegan = resolve; });
  const release = new Promise<void>(resolve => { signalRelease = resolve; });
  const working = f.pass(pr, "resumed-in-process", {
    dispatchFix: async () => { signalBegan(); await release; return true; },
  });
  await began;
  try {
    const contender = await f.pass(pr, "concurrent-contender");
    assert.equal(contender.actions.find(action => action.prNumber === prNumber)?.acted, false);
    assert.equal(f.rows.findLast(row => row.step === "sweep.disposed")?.stand_down_reason, "a fix round for this task is still live");
    assert.equal(f.counts().reviews, 0);
  } finally {
    signalRelease();
    await working;
  }
});

test("a resumed green proof round uses its archived report for repair", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const archive = { runId: "fix-child", rung: "fix-1-10" };
  const text = "FIX_OUTCOME: FIXED without proposing a proof";
  assert.ok(archiveWorkerTranscript({ ...archive, root: f.checkout, taskId, text }, f.log));
  for (const bodyRepair of [true, false]) {
    const proofs = [{ claim: "a discriminating proof is required", proof: "grep: x in src/example.ts",
      proofExec: "executed_stale" as const }];
    const outcome = await runFixRungFromModule({
      ...f.args(f.pushedHead, f.checkout),
      resumeCi: { state: "green", handoff: {
        headSha: f.pushedHead, priorHeadSha: f.initialHead, roundId: "proof-round", strikes: 1, retriggers: 0,
        mode: "proof-discrimination", proofDiscrimination: { ...(bodyRepair ? { bodyRepair: true } : {}), proofs },
        transcript: archive,
      } },
      deps: f.rungDeps,
    }, fixCommandHost());
    if (bodyRepair) {
      assert.equal(outcome.outcome, "stood_down");
      assert.match(outcome.reason ?? "", /capped proof not repaired in the PR body/);
    } else {
      assert.equal(outcome.outcome, "fixed");
    }
  }
});

test("W1-T15286 criterion 2: the detached rung hands the archived proposal to taskless proof repair", async (t) => {
  const f = fixture(t, true);
  await f.handOff();
  const claim = "a discriminating proof is required";
  const oldProof = "grep: old in src/example.ts";
  const newProof = "grep: fixed in src/example.ts";
  const proposal = [
    "FIX_OUTCOME: FIXED", "PROOF_AMENDMENT:", `1. claim: ${claim}`,
    `   old_proof: ${oldProof}`, `   new_proof: ${newProof}`,
  ].join("\n");
  const archive = { runId: "fix-child", rung: "fix-1-10" };
  const saved = archiveWorkerTranscript({ ...archive, root: f.checkout, taskId: "PLAN-fix", text: proposal }, f.log);
  assert.ok(saved);
  const options: Parameters<typeof runFixRungFromModule>[0] = {
    ...f.args(f.pushedHead, f.checkout),
    resumeCi: { state: "green", handoff: {
      headSha: f.pushedHead, priorHeadSha: f.initialHead, roundId: "proof-round", strikes: 1, retriggers: 0,
      mode: "proof-discrimination", proofDiscrimination: {
        bodyRepair: true, proofs: [{ claim, proof: oldProof, proofExec: "executed_stale" }],
      },
      transcript: archive,
    } },
    deps: f.rungDeps,
  };
  let repairs = 0;
  const host = {
    ...fixCommandHost(),
    dispatchBodyProofRepair: async (input: { transcriptText: string }) => {
      if (input.transcriptText === "") return { kind: "refused", reason: "no proposal" };
      assert.equal(input.transcriptText.trimEnd(), proposal);
      assert.equal(parseProofAmendmentProposal(input.transcriptText)[0]?.newProof, newProof);
      repairs++;
      return { kind: "written" };
    },
  };
  const success = await runFixRungFromModule(options, host);
  assert.equal(success.outcome, "fixed");
  assert.equal(repairs, 1);
  assert.equal(f.counts().reviews, 1);

  await writeFile(saved.path, "missing archive front matter");
  const corrupt = await runFixRungFromModule(options, host);
  assert.equal(corrupt.outcome, "stood_down");
  assert.match(String(f.rows.findLast(row => row.step === "fix.ci_wait_transcript_unreadable")?.reason), /invalid archived fix transcript header/);

  const resumeCi = options.resumeCi!;
  const invalid = { ...resumeCi, handoff: { ...resumeCi.handoff, transcript: { ...archive, runId: "../invalid" } } };
  const refused = await runFixRungFromModule({ ...options, resumeCi: invalid }, host);
  assert.equal(refused.outcome, "stood_down");
  assert.match(String(f.rows.findLast(row => row.step === "fix.ci_wait_transcript_unreadable")?.reason), /invalid archived fix transcript identity/);
  assert.equal(repairs, 1);
});

test("an unchanged failed review on a resumed head records a false block", async (t) => {
  const f = fixture(t);
  await f.handOff();
  const claim = "the same unmet criterion";
  let reviewed = false;
  const args = f.args(f.pushedHead, f.checkout);
  const outcome = await runFixRung({
    ...args,
    resumeCi: { state: "green", handoff: {
      headSha: f.pushedHead, priorHeadSha: f.pushedHead, roundId: "false-block", strikes: 1, retriggers: 0,
      mode: "reviewer-unmet", priorUnmetClaims: [claim],
    } },
    deps: {
      ...f.rungDeps,
      runReview: async () => {
        reviewed = true;
        return { ...args.initialReview, state: "failure", headSha: f.pushedHead,
          criteria: [{ claim, proof: "grep: x in src/example.ts", met: false, reason: "still absent", proof_exec: "executed_fail" }] };
      },
      readLiveState: async () => ({ ok: true, state: reviewed ? "CLOSED" : "OPEN" }),
    },
  });
  assert.equal(outcome.outcome, "stood_down");
  assert.equal(f.rows.some(row => row.step === "fix.false_block"), true);
});

test("a live resumed child holds ordinary repair on another head for that task", async (t) => {
  const f = fixture(t);
  let finish!: () => void;
  const settled = new Promise<void>(resolve => { finish = resolve; });
  const registration = sweep.adoptChildWork({
    runId: "live-resumed-fix", taskId, settled,
    work: { kind: "fix-dispatch", prNumber, headSha: f.initialHead, fixKey: `${taskId}@${f.initialHead}`,
      inputs: { resumesFixCi: true } },
  }, f.log);
  try {
    let dispatched = false;
    const newer = { ...f.view(f.pushedHead, "red"), ciFailures: [{ name: "ci-gate", logTail: "required check failed" }] };
    await f.pass(newer, "ordinary-repair", { dispatchFix: async () => { dispatched = true; return true; } });
    assert.equal(dispatched, false);
    assert.equal(f.rows.findLast(row => row.step === "sweep.disposed")?.stand_down_reason, "a fix child for this task is still live");
  } finally {
    finish();
    await registration;
  }
});

test("W1-T15286 invariant one-round-per-head: a live sibling holds the task and two later passes resume only once", async (t) => {
  const f = fixture(t);
  await f.handOff();
  let settle!: () => void;
  const settled = new Promise<void>(resolve => { settle = resolve; });
  const registration = sweep.adoptChildWork({
    runId: "live-fix-sibling", taskId, settled,
    work: { kind: "fix-dispatch", prNumber: prNumber + 1, headSha: f.initialHead, fixKey: `${taskId}@${f.initialHead}` },
  }, f.log);
  try {
    await f.pass(f.view(f.pushedHead, "green"), "live-sibling");
    assert.equal(f.counts().reviews, 0);
  } finally {
    settle();
    await registration;
  }
  await Promise.all([
    f.pass(f.view(f.pushedHead, "green"), "concurrent-pass-one"),
    f.pass(f.view(f.pushedHead, "green"), "concurrent-pass-two"),
  ]);
  await f.pass(f.view(f.pushedHead, "green"), "later-pass");
  assert.equal(f.rows.filter(row => row.step === "fix.live_round_resumed").length, 1);
  assert.deepEqual(f.counts(), { spawns: 1, pushes: 1, polls: 0, reviews: 1 });
});
