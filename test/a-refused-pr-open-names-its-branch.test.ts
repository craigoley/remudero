// A refused PR open used to strand its branch: both push paths land the run branch on origin BEFORE the
// checked opener runs its filed proofs, and a refusal then threw `run.error` naming no branch. Five runs on
// 2026-09-28 (W1-T3720, 3741, 3745, 3759, 3765) left pushed, PR-less branches holding finished work that
// nothing recorded. These tests drive the REAL runTask against a local origin and assert the refusal now
// names the branch and head it left behind, and escalates only the class a rebuild cannot clear.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { IssueGateway } from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlan } from "#src/lib/plan.js";
import { REFUSED_HEAD_KEPT_STEP } from "#src/lib/refused-build-head.js";
import { bodyWithFailingProofAtOpen, openPullRequestChecked, PrOpenRefusedError, recordRefusedPrOpen } from "#src/lib/pr-open.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { spawnWorker } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { buildRun, cleanIsolationExec, FIXTURE_OWNER, holdingContainmentExec, OFFLINE_GITHUB, planFor, readLedger, TASK_ID, workerResult, reclaimRunWorktree, runTask, runTaskBody, type RunTaskContext } from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** Recon succeeds; the implement worker commits a change and reports no PR, so the harness pushes and opens. */
const committingSpawn: typeof spawnWorker = (() => {
  let calls = 0;
  return async (args: { cwd: string }) => {
    calls += 1;
    if (calls % 2 === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
    writeFileSync(join(args.cwd, "README.md"), "seed\nthe worker's change\n");
    execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qam", "fix: the worker's change"]);
    return workerResult({ text: "REPORT\ncommitted, no PR opened\n" });
  };
})() as unknown as typeof spawnWorker;

function originBranches(origin: string): Map<string, string> {
  const out = execFileSync("git", ["--git-dir", origin, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/"], { encoding: "utf8" });
  return new Map(out.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]));
}

test("a build whose filed proof fails at open is refused with that proof named and its branch kept, never opened red", async () => {
  const fx = buildRun("grep: NEVER_WRITTEN_MARK in README.md");
  try {
    const created: string[][] = [];
    const proofRuns: string[] = [];
    const result = await withLiveWritesAllowed(() =>
      runTask(TASK_ID, {
        skipGitSync: true,
        // Named, not read from the checkout's origin: a fresh checkout with no `remote.origin.url` (the
        // reviewer's sandbox) would otherwise make runTask throw OwnerRepoUnresolvableError before any open.
        owner: FIXTURE_OWNER,
        planPath: fx.planPath,
        config: fx.config,
        github: OFFLINE_GITHUB,
        spawn: committingSpawn,
        containmentExec: holdingContainmentExec,
        isolationExec: cleanIsolationExec,
        otherOpenPrReader: async () => [],
        prOpenProofRunner: async (proof) => {
          proofRuns.push(proof);
          return { status: 1, stdout: "verdict:    fail\ncause:      grep finds no match" };
        },
        prCreateExec: (_command, args) => {
          created.push(args);
          return "";
        },
      }),
    );
    const ledger = readLedger(fx.root);
    assert.deepEqual(proofRuns, ["grep: NEVER_WRITTEN_MARK in README.md"], "the filed proof ran once and failed cleanly");
    assert.equal(ledger.filter((row) => row.step === "pr.opened_with_failing_proof").length, 0, "a failing proof never opens red");
    assert.deepEqual(created, [], "the PR create never ran for a known-red build");
    const refused = ledger.filter((row) => row.step === "pr.open_refused");
    assert.equal(refused.length, 1, "the refusal names the branch it left behind");
    assert.equal(refused[0]?.refusal_class, "branch-gap");
    assert.equal(refused[0]?.proof, "grep: NEVER_WRITTEN_MARK in README.md");
    assert.match(String(refused[0]?.proof_output), /grep finds no match/);
    assert.equal(originBranches(fx.origin).get(String(refused[0]?.branch)), refused[0]?.head_sha, "the branch is kept on origin");
    assert.equal(result.verdict, "failed");
  } finally {
    fx.cleanup();
  }
});

test("a pr open refused on a stale proof escalates naming the branch", async () => {
  const fx = buildRun("grep: seed in README.md");
  try {
    const created: Array<{ title: string; body: string }> = [];
    const issues: IssueGateway = {
      create: (title, body) => {
        created.push({ title, body });
        return "https://github.com/acme/remudero/issues/7";
      },
      listOpen: () => [],
      ensureLabel: () => true,
    };
    const plan = loadPlan(fx.planPath);
    const ctx: RunTaskContext = {
      config: fx.config,
      fetchPrBodyFn: async () => {
        throw new Error("PR body fetch is unreachable in this fixture");
      },
      github: OFFLINE_GITHUB,
      isMerged: () => false,
      ledgerPath: join(fx.root, "state", "ledger.ndjson"),
      log: () => {},
      openTaskIds: new Set([TASK_ID]),
      opts: { containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, prOpenRefusalIssues: issues },
      owner: "acme",
      plan,
      planPath: fx.planPath,
      recordDecisionFn: () => ({ landed: false, files: [] }),
      repoRoot: REPO_ROOT,
      runId: `${TASK_ID}-1`,
      runReviewFn: async () => {
        throw new Error("review is unreachable in this fixture");
      },
      say: () => {},
      spawn: committingSpawn,
      task: plan.byId.get(TASK_ID)!,
      taskId: TASK_ID,
      workerStateSensor: { observer: () => {}, startPolling: () => () => {}, setRunawayBound: () => {} },
    };
    const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
    ctx.log = (step, extra) => rows.push({ step, extra });
    const result = await withLiveWritesAllowed(() => runTaskBody(ctx));
    assert.equal(result.verdict, "failed");
    const refused = rows.find((row) => row.step === "pr.open_refused")?.extra ?? {};
    assert.equal(refused.refusal_class, "stale-proof");
    assert.equal(created.length, 1, "one escalation issue");
    assert.ok(created[0]?.body.includes(String(refused.branch)), "the escalation names the kept branch");
    assert.ok(created[0]?.body.includes(String(refused.head_sha)), "and its head");
    const verdict = rows.find((row) => row.step === "verdict")?.extra ?? {};
    assert.equal(verdict.issue_url, "https://github.com/acme/remudero/issues/7");
  } finally {
    fx.cleanup();
  }
});

test("the opener classifies a proof that already passes at the merge base as a stale proof", () => {
  const repo = gitRepo({ kind: "refused-open-classify" });
  try {
    mkdirSync(join(repo.dir, "plan"), { recursive: true });
    writeFileSync(join(repo.dir, "plan", "tasks.yaml"), planFor("grep: seed in README.md"));
    writeFileSync(join(repo.dir, "README.md"), "seed\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "seed");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const refuse = (stdout: string) => () => ({ status: stdout.includes("executed_stale") ? 5 : 1, stdout, stderr: "" });
    const classOf = (stdout: string): string => {
      try {
        openPullRequestChecked("", `run-${TASK_ID}-1`, repo.dir, "origin/main", refuse(stdout));
      } catch (err) {
        assert.ok(err instanceof PrOpenRefusedError);
        assert.match(err.message, /^openPullRequestChecked: /, "the message keeps the prefix runErrorCause reads");
        return err.refusalClass;
      }
      return assert.fail("the opener must refuse");
    };
    assert.equal(classOf("discrimination: executed_stale — this proof matches BOTH head and base"), "stale-proof");
    assert.equal(classOf("verdict:    fail\ncause:      absent"), "branch-gap");
  } finally {
    repo.cleanup();
  }
});

test("a branch-gap refusal records the branch without raising an escalation", () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const issues: IssueGateway = {
    create: () => assert.fail("a branch gap must not open an issue"),
  };
  const url = recordRefusedPrOpen(
    new PrOpenRefusedError("branch-gap", "W1-T1 proof did not pass against merge base (grep: x in y)"),
    { taskId: "W1-T1", branch: "run-W1-T1-1", headSha: "a".repeat(40) },
    (step, extra) => rows.push({ step, extra }),
    { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "W1-T1-1" },
  );
  assert.equal(url, null);
  assert.deepEqual(rows.map((row) => row.step), ["pr.open_refused"]);
  assert.equal(rows[0]?.extra?.branch, "run-W1-T1-1");
  assert.equal(rows[0]?.extra?.head_sha, "a".repeat(40));
});

test("a worktree that cannot be removed is ledgered and never replaces the refused verdict", () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  reclaimRunWorktree("/repo", "/repo/wt", "pr_open.refused", (step, extra) => rows.push({ step, extra }), () => {
    throw new Error("fixture: worktree is busy");
  });
  assert.deepEqual(rows, [{ step: "worktree.remove.error", extra: { on: "pr_open.refused", error: "fixture: worktree is busy" } }]);
});

test("a branch-gap proof refusal carries the checked body and the failing proof; a stale-proof one carries neither", () => {
  const repo = gitRepo({ kind: "refused-open-carry" });
  try {
    mkdirSync(join(repo.dir, "plan"), { recursive: true });
    writeFileSync(join(repo.dir, "plan", "tasks.yaml"), planFor("grep: NEVER_WRITTEN_MARK in README.md"));
    writeFileSync(join(repo.dir, "README.md"), "seed\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "seed");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const refusalFor = (stdout: string): PrOpenRefusedError => {
      try {
        openPullRequestChecked("", `run-${TASK_ID}-1`, repo.dir, "origin/main", () => ({
          status: stdout.includes("executed_stale") ? 5 : 1,
          stdout,
          stderr: "",
        }));
      } catch (err) {
        assert.ok(err instanceof PrOpenRefusedError);
        return err;
      }
      return assert.fail("the opener must refuse");
    };
    const gap = refusalFor("verdict:    fail\ncause:      absent");
    assert.equal(gap.failingProof?.proof, "grep: NEVER_WRITTEN_MARK in README.md");
    assert.match(gap.failingProof?.checkedBody ?? "", /Remudero-Task: W1-T990071/);
    assert.equal(refusalFor("discrimination: executed_stale — matches BOTH head and base").failingProof, undefined);
    assert.throws(
      () => openPullRequestChecked("", `run-${TASK_ID}-1`, repo.dir, "origin/main", () => ({
        status: null,
        error: "proof runner unavailable",
      })),
      (err) => err instanceof PrOpenRefusedError && err.failingProof === undefined,
      "an unavailable runner is a refusal, not a proof failure eligible to open",
    );
    assert.throws(
      () => openPullRequestChecked("", `run-${TASK_ID}-1`, repo.dir, "origin/main", () => ({
        status: 4,
        stdout: "verdict:    exec_error",
      })),
      (err) => err instanceof PrOpenRefusedError && err.failingProof === undefined,
      "a completed check-proof execution error cannot open as a failed proof",
    );
  } finally {
    repo.cleanup();
  }
});

test("the failing-proof note sits before the task trailer so the trailer stays last", () => {
  const body = bodyWithFailingProofAtOpen({
    proof: "grep: X in y",
    detail: "verdict: fail",
    checkedBody: "Intro\n\n## Acceptance\n\n- c | grep: X in y\n\nRemudero-Task: W1-T1",
  });
  assert.ok(body.indexOf("## Pre-open proof failure") < body.indexOf("Remudero-Task: W1-T1"));
  assert.match(body, /Remudero-Task: W1-T1$/);
});

test("a stale proof on a test-only build records it as satisfied by main instead of escalating", () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const issues: IssueGateway = {
    create: () => assert.fail("a build that found nothing to change must not open an issue"),
  };
  const url = recordRefusedPrOpen(
    new PrOpenRefusedError("stale-proof", "W1-T1 proof did not pass against merge base (unit test: x): executed_stale"),
    { taskId: "W1-T1", branch: "run-W1-T1-1", headSha: "b".repeat(40), changedFiles: ["test/x.test.ts"] },
    (step, extra) => rows.push({ step, extra }),
    { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "W1-T1-1" },
  );
  assert.equal(url, null);
  assert.deepEqual(rows.map((row) => row.step), ["pr.open_refused", "pr.open_satisfied_by_main"]);
  assert.equal(rows[1]?.extra?.task_id, "W1-T1");
  assert.deepEqual(rows[1]?.extra?.changed_files, ["test/x.test.ts"]);
});

test("a stale proof on a build that touched source, or whose diff could not be read, still escalates", () => {
  for (const changedFiles of [["test/x.test.ts", "src/x.ts"], undefined, []]) {
    let raised = 0;
    const issues: IssueGateway = {
      create: () => {
        raised += 1;
        return "https://github.com/acme/remudero/issues/9";
      },
      listOpen: () => [],
      ensureLabel: () => true,
    };
    const rows: string[] = [];
    recordRefusedPrOpen(
      new PrOpenRefusedError("stale-proof", "W1-T1 proof did not pass against merge base (unit test: x): executed_stale"),
      { taskId: "W1-T1", branch: "run-W1-T1-1", headSha: "c".repeat(40), changedFiles },
      (step) => rows.push(step),
      { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "W1-T1-1" },
    );
    assert.equal(raised, 1, `escalates for ${JSON.stringify(changedFiles)}`);
    assert.ok(!rows.includes("pr.open_satisfied_by_main"));
  }
});

const testOnlySpawn: typeof spawnWorker = (() => {
  let calls = 0;
  return async (args: { cwd: string }) => {
    calls += 1;
    if (calls % 2 === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
    mkdirSync(join(args.cwd, "test"), { recursive: true });
    writeFileSync(join(args.cwd, "test", "a-regression.test.ts"), "// the behaviour already ships\n");
    execFileSync("git", ["-C", args.cwd, "add", "test/a-regression.test.ts"]);
    execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qm", "test: pin the shipped behaviour"]);
    return workerResult({ text: "REPORT\nnothing to change; committed a regression test\n" });
  };
})() as unknown as typeof spawnWorker;

test("a run whose test-only build meets a stale proof is retired as satisfied by main, not escalated", async () => {
  const fx = buildRun("grep: seed in README.md", { files: ["README.md", "test/a-regression.test.ts"] });
  try {
    const issues: IssueGateway = {
      create: () => assert.fail("no escalation for a build that found nothing to change"),
      listOpen: () => [],
      ensureLabel: () => true,
    };
    const plan = loadPlan(fx.planPath);
    const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
    const ctx: RunTaskContext = {
      config: fx.config,
      fetchPrBodyFn: async () => {
        throw new Error("PR body fetch is unreachable in this fixture");
      },
      github: OFFLINE_GITHUB,
      isMerged: () => false,
      ledgerPath: join(fx.root, "state", "ledger.ndjson"),
      log: (step, extra) => rows.push({ step, extra }),
      openTaskIds: new Set([TASK_ID]),
      opts: { containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, prOpenRefusalIssues: issues },
      owner: "acme",
      plan,
      planPath: fx.planPath,
      recordDecisionFn: () => ({ landed: false, files: [] }),
      repoRoot: REPO_ROOT,
      runId: `${TASK_ID}-1`,
      runReviewFn: async () => {
        throw new Error("review is unreachable in this fixture");
      },
      say: () => {},
      spawn: testOnlySpawn,
      task: plan.byId.get(TASK_ID)!,
      taskId: TASK_ID,
      workerStateSensor: { observer: () => {}, startPolling: () => () => {}, setRunawayBound: () => {} },
    };
    await withLiveWritesAllowed(() => runTaskBody(ctx));
    const satisfied = rows.find((row) => row.step === "pr.open_satisfied_by_main")?.extra ?? {};
    assert.deepEqual(satisfied.changed_files, ["test/a-regression.test.ts"]);
    assert.equal(satisfied.task_id, TASK_ID);
  } finally {
    fx.cleanup();
  }
});

test("a guard task whose test-only build meets a stale proof is never retired, and is routed to a proof amendment", () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const created: Array<{ title: string; body: string }> = [];
  const issues: IssueGateway = {
    create: (title, body) => {
      created.push({ title, body });
      return "https://github.com/acme/remudero/issues/11";
    },
    listOpen: () => [],
    ensureLabel: () => true,
  };
  recordRefusedPrOpen(
    new PrOpenRefusedError("stale-proof", "W1-T2 proof did not pass against merge base (unit test: guard): executed_stale"),
    {
      taskId: "W1-T2",
      branch: "run-W1-T2-1",
      headSha: "e".repeat(40),
      changedFiles: ["test/a-guard.test.ts"],
      declaredFiles: ["test/a-guard.test.ts"],
    },
    (step, extra) => rows.push({ step, extra }),
    { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "W1-T2-1" },
  );
  const steps = rows.map((row) => row.step);
  assert.ok(!steps.includes("pr.open_satisfied_by_main"), "a guard is never retired as satisfied by main");
  assert.ok(steps.includes("pr.open_guard_proof_amendment"), "its proof is flagged for amendment");
  const amendment = rows.find((row) => row.step === "pr.open_guard_proof_amendment")?.extra ?? {};
  assert.deepEqual(amendment.proposed_proofs, ["grep: test( in test/a-guard.test.ts"]);
  assert.equal(created.length, 1, "the escalation still carries the decision");
  assert.match(created[0]!.body, /GUARD task/);
  assert.match(created[0]!.body, /grep: test\( in test\/a-guard\.test\.ts/);
});

// A finished build refused for its filed proof is opened by the next run after the record is corrected, from the branch
// it left on origin: these drive runTask several times against one origin and one ledger.
const WRONG_PROOF = "grep: NEVER_WRITTEN_MARK in README.md";
const RIGHT_PROOF = "grep: the worker's change in README.md";

/** One origin and one ledger that several runs of the task share, with the plan rewritten between them. */
function sharedOrigin() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refused-reopen-root-`));
  const planPath = join(root, "tasks.yaml");
  const origin = gitRepo({ bare: true, kind: "refused-reopen-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "refused-reopen-seed" });
  const land = (files: Record<string, string>): void => {
    mkdirSync(join(seed.dir, "plan"), { recursive: true });
    for (const [path, text] of Object.entries(files)) writeFileSync(join(seed.dir, path), text);
    seed.git("add", "-A");
    seed.git("commit", "-q", "-m", "land");
    seed.git("push", "-q", "origin", "main");
  };
  const amend = (plan: string, files: Record<string, string> = {}): void => {
    writeFileSync(planPath, plan);
    land({ "plan/tasks.yaml": plan, ...files });
  };
  amend(planFor(WRONG_PROOF), { "README.md": "seed\n" });
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(join(root, "repos"), { recursive: true });
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "fixture@remudero.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero test fixture"]);
  const rows = (): Array<Record<string, unknown>> =>
    readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  /** One run: how many workers it asked, the branch heads it tried to open, and the rows it added. */
  const run = async () => {
    const before = (() => { try { return rows().length; } catch (error) { void error; return 0; } })();
    execFileSync("git", ["-C", repoDir, "fetch", "-q", "origin"]);
    let workers = 0;
    const opened: string[] = [];
    const spawn = (async (args: { cwd: string }) => {
      workers += 1;
      if (workers === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
      writeFileSync(join(args.cwd, "README.md"), "seed\nthe worker's change\n");
      execFileSync("git", ["-C", args.cwd, "add", "-A"]);
      execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qm", "fix: the worker's change"]);
      return workerResult({ text: "REPORT\ncommitted, no PR opened\n" });
    }) as unknown as typeof spawnWorker;
    const outcome = await withLiveWritesAllowed(() => runTask(TASK_ID, {
      skipGitSync: true, owner: FIXTURE_OWNER, planPath, config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT }, github: OFFLINE_GITHUB, spawn,
      containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, otherOpenPrReader: async () => [],
      prOpenProofRunner: async (proof) => proof === RIGHT_PROOF
        ? { status: 0, stdout: "verdict:    pass" } : { status: 1, stdout: "verdict:    fail\ncause:      grep finds no match" },
      prCreateExec: (_command, args) => { opened.push(args.join(" ")); throw new Error("the fixture stops at the create"); },
    })).then((result) => result.verdict, (error) => String(error));
    return { workers, opened, outcome, rows: rows().slice(before) };
  };
  return { amend, run, origin: origin.dir, cleanup: () => { origin.cleanup(); seed.cleanup(); rmSync(root, { recursive: true, force: true }); } };
}

test("a refused finished build reopens from its kept branch once its record's proof is corrected", async () => {
  const fx = sharedOrigin();
  try {
    const first = await fx.run();
    assert.equal(first.outcome, "failed");
    assert.equal(first.workers, 2, "the first run built the task");
    const kept = first.rows.find((row) => row.step === REFUSED_HEAD_KEPT_STEP);
    assert.ok(kept, "the refusal records the finished branch");

    fx.amend(planFor("grep: ANOTHER_WRONG_MARK in README.md"));
    const second = await fx.run();
    assert.equal(second.workers, 0, "the finished branch is re-checked without a rebuild");
    assert.equal(second.outcome, "failed");
    assert.ok(second.rows.some((row) => row.step === REFUSED_HEAD_KEPT_STEP), "the second refusal is recorded against the new proof");
    assert.equal(second.rows.some((row) => row.step === "implement.checkpoint_kept"), false, "nothing is queued for an immediate retry");

    fx.amend(planFor(RIGHT_PROOF), { "OTHER.md": "main moved on\n" });
    const third = await fx.run();
    assert.equal(third.workers, 0, "no recon and no rebuild");
    assert.equal(third.rows.find((row) => row.step === "implement.checkpoint_restored")?.refused_open_corrected, true);
    assert.equal(third.opened.length, 1, `the finished branch reaches the PR create: ${third.outcome}`);
  } finally {
    fx.cleanup();
  }
});

test("a refused build whose main now conflicts goes to a worker instead of straight to open", async () => {
  const fx = sharedOrigin();
  try {
    await fx.run();
    fx.amend(planFor(RIGHT_PROOF), { "README.md": "seed\nmain wrote here too\n" });
    const second = await fx.run();
    assert.ok(second.workers >= 2, "a worker resolves the conflict");
    assert.equal(second.rows.find((row) => row.step === "implement.checkpoint_restored")?.reconciled, "merge");
  } finally {
    fx.cleanup();
  }
});

test("a refused build whose branch moved is dropped, and the next run builds afresh", async () => {
  const fx = sharedOrigin();
  try {
    const first = await fx.run();
    const kept = first.rows.find((row) => row.step === REFUSED_HEAD_KEPT_STEP);
    execFileSync("git", ["--git-dir", fx.origin, "update-ref", `refs/heads/${String(kept?.source_branch)}`, "main"]);
    fx.amend(planFor(RIGHT_PROOF));
    const second = await fx.run();
    assert.equal(second.outcome, "no_pr");
    assert.ok(second.rows.some((row) => row.step === "implement.checkpoint_dropped" && row.head_sha === kept?.head_sha));
    const third = await fx.run();
    assert.equal(third.workers, 2, "the task is built afresh");
  } finally {
    fx.cleanup();
  }
});
