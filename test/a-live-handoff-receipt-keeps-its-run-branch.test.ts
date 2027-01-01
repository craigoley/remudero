import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pendingWorkerBoundaryHandoffs, handoffReceiptsToCarry } from "#src/lib/daemon.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { DECLARED_BRANCH_GUARDS, reapBranchesCommandAsync, restoreBoundaryCheckpoint, runTask } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const taskId = "W1-T8503";
const branch = `run-${taskId}-1`;
const sha = "a".repeat(40);
const receipt = (headSha = sha) => ({ task_id: taskId, step: "verdict", verdict: "handed_off",
  reason: "freshness_yield", branch, head_sha: headSha });
const lines = (rows: Record<string, unknown>[]) => rows.map((row) => JSON.stringify(row));

async function reap(rows: Record<string, unknown>[], unreadable: boolean | "denied" | "missing" | "unconfigured" = false, prState = "none", prune = true, creditRows?: Record<string, unknown>[]) {
  const repo = gitRepo();
  const ledgerPath = join(repo.dir, "ledger.ndjson");
  const creditLedgerPath = join(repo.dir, "credit.ndjson");
  writeFileSync(ledgerPath, lines(rows).join("\n") + "\n");
  if (creditRows !== undefined) writeFileSync(creditLedgerPath, lines(creditRows).join("\n") + "\n");
  const heads = [branch, "run-W1-T99-2", "finished"];
  const deleted: string[] = [];
  const exec = (cmd: string, args: string[]): string => {
    if (args[0] === "ls-remote") return ["main", ...heads].map((name) => `${sha}\trefs/heads/${name}`).join("\n");
    if (args[0] === "for-each-ref") {
      if (args.includes("--merged=origin/main")) return heads.map((name) => `origin/${name}`).join("\n");
      return heads.map((name) => `origin/${name}\t${sha}\t1`).join("\n");
    }
    if (args[0] === "grep" && args.includes("-o")) return DECLARED_BRANCH_GUARDS.map((name) => `src/example.ts:1:${name}`).join("\n");
    if (args[0] === "grep") throw Object.assign(new Error("no citations"), { status: 1 });
    if (args[0] === "push") { deleted.push(...args.slice(args.indexOf("--delete") + 1)); return ""; }
    if (cmd === "gh") {
      if (args[1]?.includes("?head=")) return "";
      if (args[1]?.includes("state=all")) return prState === "none" ? "" : `${branch}\tclosed\t${prState === "merged"}`;
      if (args[1]?.includes("state=open")) return "";
      return "[]";
    }
    return "";
  };
  try {
    await reapBranchesCommandAsync(prune ? ["--prune"] : [], { exec, root: repo.dir, quiet: true, ownerRepo: { owner: "fixture", repo: "fixture" },
      ledgerPath: unreadable === "unconfigured" ? undefined : ledgerPath,
      creditLedgerPath: unreadable === true ? repo.dir : unreadable === "missing" ? join(repo.dir, "missing.ndjson") : creditRows === undefined ? undefined : creditLedgerPath,
      readFile: unreadable === "denied" ? (path) => {
        if (path === ledgerPath) throw Object.assign(new Error("access denied"), { code: "EACCES" });
        return readFileSync(path, "utf8");
      } : undefined });
    const report = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((raw) => JSON.parse(raw))
      .find((row) => row.step === "branch_reap.dry_run");
    return { deleted, report };
  } finally { repo.cleanup(); }
}

test("W1-T8503: the branch reap keeps a run branch a live handoff receipt names", async () => {
  for (const state of ["none", "merged", "closed"]) for (const step of ["verdict", "run.freshness_handoff"]) for (const prune of [false, true]) {
    const result = await reap([{ ...receipt(), step }], false, state, prune);
    assert.deepEqual(result.report.kept_handoff_receipt_branches, [branch]);
    assert.equal(result.report.deletable, 2, "dry run and prune report the same protected manifest");
    assert.equal(result.deleted.includes(branch), false);
    assert.deepEqual(result.deleted, prune ? ["run-W1-T99-2", "finished"] : [], "only prune deletes the unrelated heads");
    assert.equal(result.report.reasons[branch], state === "none" ? "tip_in_main" : state === "merged" ? "merged" : "closed_unmerged");
  }
});

test("W1-T8503: an unreadable ledger keeps every run-shaped head", async () => {
  for (const failure of [true, "denied"] as const) for (const state of ["none", "merged", "closed"]) for (const prune of [false, true]) {
    const result = await reap([], failure, state, prune);
    const kept = [...result.report.kept_handoff_receipt_branches, ...result.report.kept_reversible_close_branches].sort();
    assert.deepEqual(kept, [branch, "run-W1-T99-2"].sort());
    assert.equal(result.report.deletable, 1);
    assert.deepEqual(result.deleted, prune ? ["finished"] : []);
  }
});

test("W1-T8503: a missing or unconfigured ledger keeps no receipt branches", async () => {
  for (const missing of ["missing", "unconfigured"] as const) {
    const result = await reap([receipt()], missing);
    assert.ok(result.deleted.includes(branch));
    if (missing === "missing") assert.deepEqual(result.report.kept_handoff_receipt_branches, []);
  }
});

test("W1-T8503: the receipt keep reads the credit ledger instead of the report sink", async () => {
  for (const prune of [false, true]) {
    const live = await reap([], false, "none", prune, [receipt()]);
    assert.deepEqual(live.report.kept_handoff_receipt_branches, [branch]);
    assert.equal(live.report.deletable, 2);
    assert.equal(live.deleted.includes(branch), false);
    const consumed = await reap([receipt()], false, "none", prune, [receipt(), {
      task_id: taskId, step: "implement.checkpoint_dropped", source_branch: branch, head_sha: sha,
    }]);
    assert.deepEqual(consumed.report.kept_handoff_receipt_branches, []);
    assert.equal(consumed.report.deletable, 3);
    assert.equal(consumed.deleted.includes(branch), prune);
  }
});

test("W1-T8503: a consumed receipt no longer protects its branch", async () => {
  for (const end of [
    { task_id: taskId, step: "verdict", verdict: "no_pr", reason: "completed" },
    { task_id: taskId, step: "implement.checkpoint_dropped", source_branch: branch, head_sha: sha, reason: "object unavailable" },
  ]) {
    const result = await reap([receipt(), end]);
    assert.deepEqual(result.report.kept_handoff_receipt_branches, []);
    assert.ok(result.deleted.includes(branch));
  }
  const failed = await reap([receipt(), { task_id: taskId, step: "verdict", verdict: "no_pr", reason: "restart_checkpoint_restore_failed" }]);
  assert.deepEqual(failed.report.kept_handoff_receipt_branches, [branch]);
});

test("W1-T8503: a checkpoint drop stays consumed after ledger rotation", () => {
  for (const step of ["verdict", "run.freshness_handoff"]) {
    const repo = gitRepo();
    try {
      const ledgerPath = join(repo.dir, "ledger.ndjson");
      const rows = [
        { ...receipt(), step },
        { task_id: taskId, step: "implement.checkpoint_dropped", source_branch: branch, head_sha: sha, reason: "object unavailable" },
        { step: "ci.polling", detail: "x".repeat(4096) },
      ];
      assert.equal(pendingWorkerBoundaryHandoffs(lines(rows)).size, 0);
      writeFileSync(ledgerPath, lines(rows).join("\n") + "\n");
      assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 1024, smoothingWindowMs: 0 }).rotated, true);
      const rotated = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean);
      assert.ok(rotated.some((raw) => JSON.parse(raw).step === step), "rotation really kept the original receipt");
      assert.ok(rotated.some((raw) => JSON.parse(raw).step === "implement.checkpoint_dropped"), "rotation kept its matching resolution");
      assert.equal(pendingWorkerBoundaryHandoffs(rotated).size, 0, "rotation must not revive a dropped checkpoint");
      assert.deepEqual(handoffReceiptsToCarry(rotated), []);
    } finally { repo.cleanup(); }
  }
});

function fixture(inMain = false) {
  const origin = gitRepo({ bare: true });
  const repo = gitRepo();
  repo.git("config", "user.name", "receipt fixture");
  repo.git("config", "user.email", "receipt@fixture.invalid");
  repo.addRemote("origin", origin.dir);
  repo.git("push", "--quiet", "origin", "main");
  repo.git("checkout", "--quiet", "-b", branch);
  if (!inMain) {
    writeFileSync(join(repo.dir, "paid-work.txt"), "checkpoint work\n");
    repo.git("add", "paid-work.txt");
    repo.git("commit", "--quiet", "-m", "wip: checkpoint work");
  }
  const headSha = repo.git("rev-parse", "HEAD");
  repo.git("push", "--quiet", "origin", branch);
  repo.git("checkout", "--quiet", "main");
  repo.git("commit", "--quiet", "--allow-empty", "-m", "fix(other): main advanced");
  repo.git("push", "--quiet", "origin", "main");
  origin.git("update-ref", "-d", `refs/heads/${branch}`);
  const fresh = gitRepo({ cloneFrom: `file://${origin.dir}` });
  fresh.git("config", "user.name", "receipt fixture");
  fresh.git("config", "user.email", "receipt@fixture.invalid");
  const rows: Record<string, unknown>[] = [];
  const log = (step: string, data: Record<string, unknown>) => { rows.push({ step, ...data }); };
  return { origin, repo: fresh, headSha, rows, log, cleanup: () => { fresh.cleanup(); repo.cleanup(); origin.cleanup(); } };
}

test("W1-T8503: a gone checkpoint branch whose head is in main resumes on main", async () => {
  const f = fixture(true);
  try {
    const main = f.repo.git("rev-parse", "HEAD");
    const restored = await restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => f.repo.git(...args), f.log);
    assert.equal(restored.base, "main");
    assert.equal(restored.headSha, main);
    assert.equal(restored.sourceBranchAbsent, true);
    assert.equal(f.repo.git("rev-parse", "HEAD"), main);
    assert.deepEqual(f.rows, []);
    assert.equal(f.repo.git("ls-remote", "origin", `refs/heads/${branch}`), "");
  } finally { f.cleanup(); }
});

test("W1-T8503: a gone checkpoint branch with a fetchable head is recreated", async () => {
  const f = fixture();
  try {
    const calls: string[][] = [];
    const restored = await restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => {
      calls.push(args); return f.repo.git(...args);
    }, f.log);
    assert.equal(restored.base, "main");
    assert.equal(restored.sourceBranchAbsent, true);
    assert.match(f.repo.git("ls-remote", "origin", `refs/heads/${branch}`), new RegExp(`^${f.headSha}`));
    assert.equal(readFileSync(join(f.repo.dir, "paid-work.txt"), "utf8"), "checkpoint work\n");
    f.repo.git("merge-base", "--is-ancestor", f.headSha, "HEAD");
    assert.deepEqual(calls.filter((args) => args[0] === "push"), [["push",
      `--force-with-lease=refs/heads/${branch}:`, "origin", `${f.headSha}:refs/heads/${branch}`]]);
    assert.deepEqual(f.rows, [{ task_id: taskId, step: "implement.checkpoint_branch_recreated", source_branch: branch, head_sha: f.headSha }]);
  } finally { f.cleanup(); }
});

test("W1-T8503: a recreated checkpoint is merged with main when main conflicts", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.repo.dir, "paid-work.txt"), "main's conflicting work\n");
    f.repo.git("add", "paid-work.txt");
    f.repo.git("commit", "--quiet", "-m", "fix(other): add conflicting work");
    f.repo.git("push", "--quiet", "origin", "main");
    const main = f.repo.git("rev-parse", "HEAD");
    const restored = await restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => f.repo.git(...args), f.log);
    assert.equal(restored.base, "main", "W1-T10752: the run is never left on the checkpoint's own stale base");
    assert.equal(restored.reconciled, "merge");
    assert.equal(restored.sourceBranchAbsent, true);
    assert.equal(restored.headSha, f.headSha, "the checkpoint stays the first parent");
    assert.equal(restored.mainSha, main);
    assert.deepEqual(restored.mainConflicts, ["paid-work.txt"]);
    assert.equal(f.repo.git("rev-parse", "HEAD"), f.headSha);
    assert.equal(f.repo.git("rev-parse", "MERGE_HEAD"), main, "main's merge is open in the worktree");
    assert.match(readFileSync(join(f.repo.dir, "paid-work.txt"), "utf8"), /^<{7} /m, "the conflict markers stay for the worker");
    assert.equal(f.origin.git("rev-parse", "main"), main);
    assert.equal(f.origin.git("rev-parse", branch), f.headSha);
    assert.deepEqual(f.rows.map((row) => row.step), ["implement.checkpoint_branch_recreated"]);
    assert.equal(pendingWorkerBoundaryHandoffs(lines([receipt(f.headSha), ...f.rows])).size, 1);
  } finally { f.cleanup(); }
});

test("W1-T8503: an unfetchable checkpoint is dropped once and the run starts fresh", async () => {
  const f = fixture();
  try {
    f.origin.git("reflog", "expire", "--expire=now", "--all");
    f.origin.git("gc", "--prune=now");
    assert.throws(() => f.origin.git("cat-file", "-e", f.headSha), "the origin really lost the checkpoint object");
    const main = f.repo.git("rev-parse", "HEAD");
    const restored = await restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => f.repo.git(...args), f.log);
    assert.equal(restored.base, "main");
    assert.equal(restored.dropped, true);
    assert.equal(f.repo.git("rev-parse", "HEAD"), main);
    assert.equal(f.rows.length, 1);
    assert.equal(f.rows[0]?.step, "implement.checkpoint_dropped");
    assert.equal(f.rows[0]?.source_branch, branch);
    assert.equal(f.rows[0]?.head_sha, f.headSha);
    assert.ok(f.rows[0]?.reason);
    const pendingLines = lines([receipt(f.headSha), ...f.rows]);
    assert.equal(pendingWorkerBoundaryHandoffs(pendingLines).size, 0);
    assert.deepEqual(handoffReceiptsToCarry(pendingLines), []);
    for (const mismatch of [{ source_branch: "run-W1-T99-2" }, { head_sha: sha }, { task_id: "W1-T99" }]) {
      assert.equal(pendingWorkerBoundaryHandoffs(lines([receipt(f.headSha), { ...f.rows[0], ...mismatch }])).size, 1);
    }
  } finally { f.cleanup(); }
});

test("W1-T8503: a failed ls-remote or a moved head still refuses", async () => {
  const f = fixture();
  try {
    await assert.rejects(restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async () => { throw new Error("remote unavailable"); }, f.log), /remote unavailable/);
    const fetchFailure = Object.assign(new Error("fetch failed"), { stderr: "connection timed out" });
    await assert.rejects(restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => {
      if (args[0] === "fetch") throw fetchFailure;
      return f.repo.git(...args);
    }, f.log), (error) => error === fetchFailure);
    f.origin.git("update-ref", `refs/heads/${branch}`, f.origin.git("rev-parse", "main"));
    await assert.rejects(restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => f.repo.git(...args), f.log), /remote head moved/);
    assert.deepEqual(f.rows, []);
    assert.equal(pendingWorkerBoundaryHandoffs(lines([receipt(f.headSha), { task_id: taskId, step: "verdict", verdict: "no_pr", reason: "restart_checkpoint_restore_failed" }])).size, 1);
  } finally { f.cleanup(); }
});

test("W1-T8503: a concurrent branch recreation is never overwritten", async () => {
  const f = fixture();
  try {
    const main = f.origin.git("rev-parse", "main");
    await assert.rejects(restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => {
      if (args[0] === "push") f.origin.git("update-ref", `refs/heads/${branch}`, main);
      return f.repo.git(...args);
    }, f.log), /stale info/);
    assert.equal(f.origin.git("rev-parse", branch), main);
    assert.equal(f.repo.git("rev-parse", "HEAD"), main);
    assert.deepEqual(f.rows, []);
    assert.equal(pendingWorkerBoundaryHandoffs(lines([receipt(f.headSha)])).size, 1);
  } finally { f.cleanup(); }
});

test("W1-T8503: a transient fetch failure keeps the receipt recoverable on retry", async () => {
  const f = fixture();
  try {
    const main = f.repo.git("rev-parse", "HEAD");
    const failure = Object.assign(new Error("fetch failed"), { stderr: "connection timed out" });
    await assert.rejects(restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => {
      if (args[0] === "fetch") throw failure;
      return f.repo.git(...args);
    }, f.log), (error) => error === failure);
    assert.equal(f.repo.git("rev-parse", "HEAD"), main);
    assert.equal(f.repo.git("ls-remote", "origin", `refs/heads/${branch}`), "");
    assert.equal(f.rows.length, 0);
    const pending = pendingWorkerBoundaryHandoffs(lines([receipt(f.headSha), {
      task_id: taskId, step: "verdict", verdict: "no_pr", reason: "restart_checkpoint_restore_failed",
    }])).get(taskId);
    assert.deepEqual(pending, { branch, headSha: f.headSha });
    const restored = await restoreBoundaryCheckpoint(pending!, taskId, async (args) => f.repo.git(...args), f.log);
    assert.equal(restored.base, "main");
    assert.equal(restored.sourceBranchAbsent, true);
    assert.equal(f.origin.git("rev-parse", branch), f.headSha);
    assert.equal(readFileSync(join(f.repo.dir, "paid-work.txt"), "utf8"), "checkpoint work\n");
    assert.deepEqual(f.rows.map((row) => row.step), ["implement.checkpoint_branch_recreated"]);
  } finally { f.cleanup(); }
});

test("W1-T8503: a delayed checkpoint drop does not consume a newer receipt", () => {
  const newer = { ...receipt("b".repeat(40)), branch: `run-${taskId}-2`, step: "run.freshness_handoff" };
  const rows = lines([receipt(), newer, {
    task_id: taskId, step: "implement.checkpoint_dropped", source_branch: branch, head_sha: sha,
  }]);
  assert.deepEqual(pendingWorkerBoundaryHandoffs(rows).get(taskId), { branch: newer.branch, headSha: newer.head_sha });
  assert.deepEqual(handoffReceiptsToCarry(rows), []);
  rows.push(...lines([{
    task_id: taskId, step: "implement.checkpoint_dropped", source_branch: newer.branch, head_sha: newer.head_sha,
  }]));
  assert.equal(pendingWorkerBoundaryHandoffs(rows).size, 0);
});

test("W1-T8503: a delayed drop cannot release a branch with a newer checkpoint head", async () => {
  const newerHead = "b".repeat(40);
  const rows = [receipt(), { ...receipt(newerHead), step: "run.freshness_handoff" }, {
    task_id: taskId, step: "implement.checkpoint_dropped", source_branch: branch, head_sha: sha,
  }];
  assert.deepEqual(pendingWorkerBoundaryHandoffs(lines(rows)).get(taskId), { branch, headSha: newerHead });
  const live = await reap(rows);
  assert.deepEqual(live.report.kept_handoff_receipt_branches, [branch]);
  assert.equal(live.deleted.includes(branch), false, "the old head's resolution cannot release the newer work");

  const consumed = await reap([...rows, {
    task_id: taskId, step: "implement.checkpoint_dropped", source_branch: branch, head_sha: newerHead,
  }]);
  assert.deepEqual(consumed.report.kept_handoff_receipt_branches, []);
  assert.equal(consumed.deleted.includes(branch), true, "the matching resolution makes the branch reapable");
});

test("W1-T8503: an unreadable fetched head preserves the absent branch receipt", async () => {
  const f = fixture();
  try {
    const main = f.repo.git("rev-parse", "HEAD");
    const failure = new Error("FETCH_HEAD could not be read");
    await assert.rejects(restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => {
      if (args[0] === "rev-parse" && args[1] === "FETCH_HEAD") throw failure;
      return f.repo.git(...args);
    }, f.log), (error) => error === failure);
    assert.equal(f.repo.git("rev-parse", "HEAD"), main);
    assert.equal(f.repo.git("ls-remote", "origin", `refs/heads/${branch}`), "");
    assert.deepEqual(f.rows, [], "an unreadable fetched head proves neither a drop nor a recovery");
    const rows = lines([receipt(f.headSha), {
      task_id: taskId, step: "verdict", verdict: "no_pr", reason: "restart_checkpoint_restore_failed",
    }]);
    assert.deepEqual(pendingWorkerBoundaryHandoffs(rows).get(taskId), { branch, headSha: f.headSha });
    assert.deepEqual(handoffReceiptsToCarry(rows), [[taskId, { branch, headSha: f.headSha }]]);
  } finally { f.cleanup(); }
});

test("W1-T8503: a checkpoint head that moves during fetch is refused", async () => {
  const f = fixture();
  try {
    const main = f.repo.git("rev-parse", "HEAD");
    f.origin.git("update-ref", `refs/heads/${branch}`, f.headSha);
    await assert.rejects(restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => {
      if (args[0] === "fetch") f.origin.git("update-ref", `refs/heads/${branch}`, main);
      return f.repo.git(...args);
    }, f.log), /remote head moved during fetch/);
    assert.equal(f.repo.git("rev-parse", "HEAD"), main);
    assert.equal(f.origin.git("rev-parse", branch), main);
    assert.deepEqual(f.rows, [], "a moved head must neither drop the receipt nor claim recovery");
    assert.equal(pendingWorkerBoundaryHandoffs(lines([receipt(f.headSha)])).size, 1);
  } finally { f.cleanup(); }
});

test("W1-T8503: a mismatched fetched object is dropped without recreating a branch", async () => {
  const f = fixture();
  try {
    const main = f.repo.git("rev-parse", "HEAD");
    const restored = await restoreBoundaryCheckpoint({ branch, headSha: f.headSha }, taskId, async (args) => {
      if (args[0] === "rev-parse" && args[1] === "FETCH_HEAD") return main;
      return f.repo.git(...args);
    }, f.log);
    assert.equal(restored.base, "main");
    assert.equal(restored.dropped, true);
    assert.equal(f.repo.git("rev-parse", "HEAD"), main);
    assert.equal(f.repo.git("ls-remote", "origin", `refs/heads/${branch}`), "");
    assert.equal(f.rows.length, 1);
    assert.equal(f.rows[0]?.reason, "fetched object does not match the checkpoint head");
    assert.equal(pendingWorkerBoundaryHandoffs(lines([receipt(f.headSha), ...f.rows])).size, 0);
  } finally { f.cleanup(); }
});

test("W1-T8503: absent checkpoint recovery reaches recon in the same dispatch", async () => {
  for (const recoveryMode of ["in_main", "fetchable", "unfetchable"]) {
    const inMain = recoveryMode === "in_main";
    const f = fixture(inMain);
    const root = gitRepo();
    try {
      if (recoveryMode === "unfetchable") { f.origin.git("reflog", "expire", "--expire=now", "--all"); f.origin.git("gc", "--prune=now"); }
      mkdirSync(join(root.dir, "repos"));
      renameSync(f.repo.dir, join(root.dir, "repos", "remudero"));
      mkdirSync(join(root.dir, "state"));
      const ledgerPath = join(root.dir, "state", "ledger.ndjson");
      writeFileSync(ledgerPath, lines([{ ...receipt(f.headSha), step: "run.freshness_handoff" }]).join("\n") + "\n");
      const planPath = join(root.dir, "tasks.yaml");
      writeFileSync(planPath, `- id: ${taskId}\n  title: receipt fixture\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: high\n  origin: test\n  status: queued\n  files: [paid-work.txt]\n`);
      let calls = 0;
      let observed: Record<string, unknown>[] = [];
      const stopped = new Error("fixture reached recon");
      const dispatch = () => withLiveWritesAllowed(() => runTask(taskId, {
        config: { claudeBin: "/bin/true", root: root.dir, installRoot: process.cwd() },
        skipGitSync: true, planPath,
        github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
        claimReserver: { mintAnchor: () => "receipt-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
        containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
        isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
        externalWaitFreshness: () => undefined,
        spawn: async (args) => {
          calls++;
          observed = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((raw) => JSON.parse(raw));
          const workerHead = f.origin.git("-C", args.cwd, "rev-parse", "HEAD");
          if (recoveryMode === "fetchable") {
            assert.equal(readFileSync(join(args.cwd, "paid-work.txt"), "utf8"), "checkpoint work\n");
            f.origin.git("-C", args.cwd, "merge-base", "--is-ancestor", f.headSha, workerHead);
            f.origin.git("-C", args.cwd, "merge-base", "--is-ancestor", "origin/main", workerHead);
            assert.equal(f.origin.git("rev-parse", branch), f.headSha);
            const recreated = observed.filter((row) => row.step === "implement.checkpoint_branch_recreated");
            assert.deepEqual(recreated.map((row) => [row.task_id, row.source_branch, row.head_sha]), [[taskId, branch, f.headSha]]);
          } else assert.equal(workerHead, f.origin.git("rev-parse", "main"));
          throw stopped;
        },
      }));
      await assert.rejects(dispatch(), (error) => error === stopped);
      assert.equal(calls, 1, "this dispatch starts a worker after recovering the absent branch");
      assert.equal(observed.some((row) => row.step === "verdict"), false, "recovery does not burn a no_pr dispatch");
      const recovery = observed.filter((row) => row.step === (recoveryMode === "unfetchable" ? "implement.checkpoint_dropped" : "implement.checkpoint_restored"));
      assert.equal(recovery.length, 1);
      assert.equal(recovery[0].task_id, taskId);
      assert.equal(recovery[0].source_branch, branch);
      if (recoveryMode !== "unfetchable") {
        assert.equal(recovery[0].source_branch_absent, true);
        assert.equal(recovery[0].source_head_sha, f.headSha);
        assert.equal(recovery[0].base, "main");
        assert.ok(recovery[0].restored_head_sha);
      }
      else {
        assert.equal(recovery[0].head_sha, f.headSha);
        assert.equal(pendingWorkerBoundaryHandoffs(lines(observed)).size, 0);
        assert.deepEqual(handoffReceiptsToCarry(lines(observed)), []);
        const firstRun = observed.find((row) => row.step === "implement.checkpoint_dropped")?.run_id;
        await assert.rejects(dispatch(), (error) => error === stopped);
        assert.equal(calls, 2, "the next dispatch starts a fresh worker after the drop consumed its receipt");
        assert.equal(observed.filter((row) => row.step === "implement.checkpoint_dropped").length, 1,
          "the next dispatch does not attempt to drop the same checkpoint again");
        assert.equal(observed.some((row) => row.step === "implement.checkpoint_restored"), false);
        const secondRun = observed.findLast((row) => row.step === "run.start")?.run_id;
        assert.ok(secondRun && secondRun !== firstRun);
        assert.equal(observed.some((row) => row.run_id === secondRun && row.step === "verdict"), false,
          "the second dispatch reaches its worker without a verdict; the first worker error remains history");
        assert.ok(observed.some((row) => row.run_id !== firstRun && row.task_id === taskId),
          "the second worker belongs to a new dispatch");
      }
    } finally { root.cleanup(); f.cleanup(); }
  }
});
