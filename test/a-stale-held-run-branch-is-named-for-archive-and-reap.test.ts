// test/a-stale-held-run-branch-is-named-for-archive-and-reap.test.ts
//
// LIVE 2026-11-01: craigoley/remudero carried 506 branches. planBranchReap held 311 no-PR run branches of tasks
// already shipped by a sibling attempt as `named_task_credited` and 99 of unshipped tasks as `named_task_open`,
// pending an adjudication nothing performs, so they never left. The repo-hygiene shadow names the stale ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  archiveStaleHoldsSteps, parseDispatchClaimTaskIds, planStaleHoldArchive, STALE_CREDITED_HOLD_MS, STALE_HOLD_ARCHIVE_CAP,
  STALE_UNSHIPPED_HOLD_MS, staleHoldRestoreCommand, type RemoteBranchTip, type StaleHoldCandidate, type StaleHoldFacts,
} from "#src/lib/branch-reaper.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStepsSync } from "#src/lib/git-push.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { loadPolicy } from "#src/lib/policy.js";
import { reapBranchesCommand } from "#src/run-task.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-11-01T13:00:00Z");
const DAY = 86_400_000;
const held = (name: string, taskId: string, over: Partial<StaleHoldFacts> = {}): StaleHoldFacts =>
  ({ name, prState: "none", tipInMain: false, namedInSource: false, namedTaskId: taskId, ...over });
const tip = (ageDays: number | undefined): RemoteBranchTip =>
  ({ sha: `sha-${ageDays}`, committedAtMs: ageDays === undefined ? undefined : NOW - ageDays * DAY });
/** The live `ls-remote` sha for every tip: what a fresh remote-tracking read agrees with. */
const liveOf = (tips: ReadonlyMap<string, RemoteBranchTip>) => new Map([...tips].map(([n, t]) => [n, t.sha]));

test("a held run branch is named only once it is stale for its kind, with every fact read", () => {
  const facts = [
    held("run-W1-T1-1", "W1-T1"), held("run-W1-T2-2", "W1-T2"), held("run-W1-T3-3", "W1-T3"),
    held("run-W1-T4-4", "W1-T4"), held("run-W1-T5-5", "W1-T5"), held("run-W1-T6-6", "W1-T6", { tipInMain: "unknown" }),
    held("run-W1-T7-7", "W1-T7", { prState: "unknown" }), held("run-W1-T8-8", "W1-T8"), held("probe-W1-T9", "W1-T9"),
    held("run-W1-T10-10", "W1-T10", { namedInSource: true }),
  ];
  const reasons: Record<string, string> = {
    "run-W1-T1-1": "named_task_credited", "run-W1-T2-2": "named_task_credited", "run-W1-T3-3": "named_task_open",
    "run-W1-T4-4": "named_task_open", "run-W1-T5-5": "named_task_credited", "run-W1-T6-6": "named_task_credited",
    "run-W1-T7-7": "named_task_credited", "run-W1-T8-8": "no_pr_ever", "probe-W1-T9": "named_task_credited",
    "run-W1-T10-10": "named_task_credited",
  };
  const tips = new Map<string, RemoteBranchTip>([
    ["run-W1-T1-1", tip(8)], ["run-W1-T2-2", tip(6)], ["run-W1-T3-3", tip(15)], ["run-W1-T4-4", tip(10)],
    ["run-W1-T5-5", tip(undefined)], ["run-W1-T6-6", tip(30)], ["run-W1-T7-7", tip(30)], ["run-W1-T8-8", tip(30)],
    ["probe-W1-T9", tip(30)], ["run-W1-T10-10", tip(30)],
  ]);
  const named = planStaleHoldArchive({ facts, reasons, tips, liveShaByName: liveOf(tips), nowMs: NOW, claimedTaskIds: new Set() });
  assert.deepEqual(named.map((c) => [c.name, c.reason]), [
    ["run-W1-T1-1", "credited_sibling_stale"],
    ["run-W1-T3-3", "orphan_unshipped_stale"],
  ]);
  assert.equal(named[0]!.sha, "sha-8");
  assert.ok(STALE_CREDITED_HOLD_MS === 7 * DAY && STALE_UNSHIPPED_HOLD_MS === 14 * DAY);
  // A live dispatch claim keeps its task's branch, and an unread claim list names nothing.
  assert.deepEqual(planStaleHoldArchive({ facts, reasons, tips, liveShaByName: liveOf(tips), nowMs: NOW, claimedTaskIds: new Set(["W1-T1"]) })
    .map((c) => c.name), ["run-W1-T3-3"]);
  assert.deepEqual(planStaleHoldArchive({ facts, reasons, tips, liveShaByName: liveOf(tips), nowMs: NOW, claimedTaskIds: undefined }), []);
});

test("a run branch the slug matcher never names is read from its run shape, credited or not", () => {
  const facts = [held("run-W1-T20-1", "W1-T20", { namedTaskId: undefined }), held("run-W1-T21-2", "W1-T21", { namedTaskId: undefined }),
    held("run-W1-T22-3", "W1-T22", { namedTaskId: undefined })];
  const reasons = { "run-W1-T20-1": "no_pr_ever", "run-W1-T21-2": "no_pr_ever", "run-W1-T22-3": "no_pr_ever" };
  const tips = new Map<string, RemoteBranchTip>([["run-W1-T20-1", tip(8)], ["run-W1-T21-2", tip(8)], ["run-W1-T22-3", tip(15)]]);
  const runTaskByBranch = new Map([["run-W1-T20-1", "W1-T20"], ["run-W1-T21-2", "W1-T21"], ["run-W1-T22-3", "W1-T22"]]);
  const input = { facts, reasons, tips, liveShaByName: liveOf(tips), nowMs: NOW, claimedTaskIds: new Set<string>(), runTaskByBranch };
  assert.deepEqual(planStaleHoldArchive({ ...input, creditedTaskIds: new Set(["W1-T20"]) }).map((c) => [c.name, c.reason]), [
    ["run-W1-T20-1", "credited_sibling_stale"],
    ["run-W1-T22-3", "orphan_unshipped_stale"],
  ]);
  assert.deepEqual(planStaleHoldArchive(input), [], "an unread merge credit names no no_pr_ever branch");
});

test("a stale remote-tracking tip names nothing: the live remote sha must match the tip it ages", () => {
  const facts = [held("run-W1-T30-1", "W1-T30"), held("run-W1-T31-2", "W1-T31")];
  const reasons = { "run-W1-T30-1": "named_task_open", "run-W1-T31-2": "named_task_open" };
  const tips = new Map<string, RemoteBranchTip>([["run-W1-T30-1", tip(30)], ["run-W1-T31-2", tip(30)]]);
  // The remote moved run-W1-T30-1 past the local tip, and run-W1-T31-2 is gone from the live listing.
  const liveShaByName = new Map([["run-W1-T30-1", "pushed-since"]]);
  assert.deepEqual(planStaleHoldArchive({ facts, reasons, tips, liveShaByName, nowMs: NOW, claimedTaskIds: new Set() }), []);
  assert.deepEqual(planStaleHoldArchive({ facts, reasons, tips, liveShaByName: liveOf(tips), nowMs: NOW, claimedTaskIds: new Set() })
    .map((c) => c.name), ["run-W1-T30-1", "run-W1-T31-2"], "the same branches are named once the live sha agrees");
});

test("the dispatch-claim listing yields the claimed task ids", () => {
  assert.deepEqual([...parseDispatchClaimTaskIds("abc\trefs/rmd-dispatch/W1-T42\nfff\trefs/rmd-dispatch/W1-T7\n\n")],
    ["W1-T42", "W1-T7"]);
  assert.deepEqual([...parseDispatchClaimTaskIds("")], []);
});

test("a reap pass ledgers the stale held run branch in shadow and deletes nothing", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { reapBranchesCommand } = await import("#src/run-task.js");
  const { RMD_TMP_PREFIX } = await import("#src/lib/tmp.js");
  const pass = (claims: string, liveSha = "b2b2b2") => {
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-hygiene-`));
    const ledgerPath = join(dir, "ledger.ndjson");
    const calls: string[][] = [];
    const exec = (cmd: string, args: string[]): string => {
      calls.push([cmd, ...args]);
      if (args[0] === "ls-remote") return args.includes("refs/rmd-dispatch/*") ? claims : `a1\trefs/heads/main\n${liveSha}\trefs/heads/run-W1-T5-1700000000000\n`;
      if (args[0] === "for-each-ref") return args.includes("--merged=origin/main") ? "origin/main\n" : `origin/main\ta1\t1\norigin/run-W1-T5-1700000000000\tb2b2b2\t${Math.floor((NOW - 30 * DAY) / 1000)}\n`;
      if (args[0] === "merge-base") throw new Error("not an ancestor");
      if (args[0] === "rev-parse") return "b2b2b2\n";
      if (args[0] === "grep") throw Object.assign(new Error("exit 1"), { status: 1 });
      if (cmd === "gh") return "";
      return "";
    };
    const realLog = console.log;
    console.log = () => {};
    try {
      reapBranchesCommand([], { exec, ledgerPath, clock: { now: () => NOW }, loadPlan: () => ({ tasks: [{ id: "W1-T5" }] }) as never });
    } finally { console.log = realLog; }
    const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    rmSync(dir, { recursive: true, force: true });
    return { row: rows.find((r) => r.step === "branch_reap.hygiene_shadow"), calls };
  };
  const { row, calls } = pass("");
  assert.equal(row?.mode, "shadow");
  assert.equal(row.claims_read, true);
  assert.equal(row.would_reap, 1);
  assert.equal(row.orphan_unshipped_stale, 1);
  assert.deepEqual(row.candidates, [{ name: "run-W1-T5-1700000000000", sha: "b2b2b2", reason: "orphan_unshipped_stale", age_days: 30 }]);
  assert.ok(!calls.some((c) => c.includes("--delete") || c.includes("update-ref")), "shadow deletes and archives nothing");
  assert.equal(pass("ff\trefs/rmd-dispatch/W1-T5\n").row?.would_reap, 0, "a live dispatch claim keeps the branch");
  assert.equal(pass("", "c3c3c3").row?.would_reap, 0, "a live remote sha past the local tracking tip names nothing");
});

test("an unreadable dispatch-claim listing names nothing and ledgers why", async () => {
  const { runStepsSync } = await import("#src/lib/git-push.js");
  const { readDispatchClaimTaskIdsSteps } = await import("#src/lib/branch-reaper.js");
  const read = runStepsSync(readDispatchClaimTaskIdsSteps(() => { throw new Error("origin unreachable"); }));
  assert.deepEqual(read, { error: "origin unreachable" });
});

// Act mode (operator ruling 2026-11-01, "Build act mode, flag off"), folded in from its own suite so this
// branch adds no new importer of src/run-task.ts (the affected-suite reach ratchet is at its ceiling):
// Operator ruling 2026-11-01: "Build act mode, flag off". The repo-hygiene shadow names stale held run
// branches; act mode, armed only by `sweep.armStaleBranchArchive`, archives each tip under
// refs/rmd-recovery/reaped/<name>/<sha> and deletes the branch in ONE atomic push leased on that sha, so
// both happen or neither does, and nothing happens if the branch moved.
const BRANCH = "run-W1-T5-1700000000000";
const SHA = "b2b2b2";
const ATOMIC_PUSH = ["git", "push", "--atomic", `--force-with-lease=refs/heads/${BRANCH}:${SHA}`, "origin",
  `${SHA}:refs/rmd-recovery/reaped/${BRANCH}/${SHA}`, `:refs/heads/${BRANCH}`];

/** One reap pass over a corpus holding one stale unshipped run branch (30 days, no PR, tip not in main). */
function pass(rest: string[], opts: { armed?: boolean; root?: string; pushFails?: boolean; openPullMoves?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-act-`));
  const ledgerPath = join(dir, "ledger.ndjson");
  const calls: string[][] = [];
  const exec = (cmd: string, args: string[]): string => {
    calls.push([cmd, ...args]);
    if (opts.openPullMoves && args[0] === "for-each-ref" && args.at(-1) === "refs/rmd-branch-reap/pulls") {
      return `refs/rmd-branch-reap/pulls/7\t${calls.filter((c) => c[1] === "fetch").length > 1 ? "after" : "before"}`;
    }
    if (opts.openPullMoves && cmd === "gh" && args[1].includes("state=open")) return "some-feature\t7\tafter";
    if (args[0] === "ls-remote") return args.includes("refs/rmd-dispatch/*") ? "" : `a1\trefs/heads/main\n${SHA}\trefs/heads/${BRANCH}\n`;
    if (args[0] === "for-each-ref") return args.includes("--merged=origin/main") ? "origin/main\n" : `origin/main\ta1\t1\norigin/${BRANCH}\t${SHA}\t${Math.floor((NOW - 30 * DAY) / 1000)}\n`;
    if (args[0] === "merge-base") throw new Error("not an ancestor");
    if (args[0] === "rev-parse") return `${SHA}\n`;
    if (args[0] === "grep") throw Object.assign(new Error("exit 1"), { status: 1 });
    if (args[0] === "push" && opts.pushFails) throw new Error("! [rejected] (stale info)");
    return "";
  };
  const out: string[] = [];
  const realLog = console.log;
  const realErr = console.error;
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { out.push(a.join(" ")); };
  try {
    reapBranchesCommand(rest, { exec, ledgerPath, clock: { now: () => NOW }, loadPlan: () => ({ tasks: [{ id: "W1-T5" }] }) as never,
      ...(opts.root ? { root: opts.root } : {}), ...(opts.armed !== undefined ? { armStaleBranchArchive: opts.armed } : {}) });
  } finally {
    console.log = realLog;
    console.error = realErr;
  }
  const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  rmSync(dir, { recursive: true, force: true });
  return {
    archived: rows.find((r) => r.step === "branch_reap.hygiene_archived"),
    shadow: rows.find((r) => r.step === "branch_reap.hygiene_shadow"),
    pushes: calls.filter((c) => c[1] === "push"),
    out,
  };
}

test("armed, a stale held branch is archived and deleted in ONE atomic push leased on its sha", () => {
  const { archived, shadow, pushes, out } = pass(["--archive-stale"], { armed: true });
  assert.deepEqual(pushes, [ATOMIC_PUSH]);
  assert.equal(archived?.mode, "act");
  assert.deepEqual(archived.archived, [{ name: BRANCH, sha: SHA, reason: "orphan_unshipped_stale",
    archive_ref: `refs/rmd-recovery/reaped/${BRANCH}/${SHA}` }]);
  assert.deepEqual(archived.failed, []);
  assert.equal(archived.capped, 0);
  assert.equal(archived.restore, "git fetch origin refs/rmd-recovery/reaped/<name>/<sha>:refs/rmd-recovery/reaped/<name>/<sha> && git push origin refs/rmd-recovery/reaped/<name>/<sha>:refs/heads/<name>");
  assert.equal(shadow, undefined, "act mode replaces the shadow row");
  const ref = `refs/rmd-recovery/reaped/${BRANCH}/${SHA}`;
  assert.ok(out.includes(`  restore: git fetch origin ${ref}:${ref} && git push origin ${ref}:refs/heads/${BRANCH}`));
});

test("a stale held branch is archived although an unrelated open PR moved during the pass", () => {
  const { archived, pushes } = pass(["--archive-stale"], { armed: true, openPullMoves: true });
  assert.deepEqual(pushes, [ATOMIC_PUSH]);
  assert.deepEqual([archived.would_reap, archived.withheld, archived.open_pulls_moved], [1, 0, false]);
});

test("unarmed, the stale held branch is only ledgered in shadow and nothing is pushed", () => {
  for (const run of [pass(["--archive-stale"], { armed: false }), pass([], { armed: true })]) {
    assert.deepEqual(run.pushes, []);
    assert.equal(run.archived, undefined);
    assert.equal(run.shadow?.mode, "shadow");
    assert.equal(run.shadow.would_reap, 1);
  }
});

test("a failed archive push is ledgered as failed and its branch is kept", () => {
  const { archived, pushes } = pass(["--archive-stale"], { armed: true, pushFails: true });
  assert.deepEqual(pushes, [ATOMIC_PUSH]);
  assert.deepEqual(archived.archived, []);
  assert.equal(archived.failed.length, 1);
  assert.equal(archived.failed[0].name, BRANCH);
  assert.match(archived.failed[0].error, /rejected/);
});

test("the stale-hold archive cap holds: 25 pushes per pass and the rest counted as capped", () => {
  assert.equal(STALE_HOLD_ARCHIVE_CAP, 25);
  const candidates: StaleHoldCandidate[] = Array.from({ length: 30 }, (_, i) =>
    ({ name: `run-W1-T${i}-1`, sha: `s${i}`, reason: "credited_sibling_stale", ageMs: 8 * DAY, taskId: `W1-T${i}` }));
  const pushes: string[][] = [];
  const outcome = runStepsSync(archiveStaleHoldsSteps(candidates, (_cmd, args) => { pushes.push(args); return ""; }));
  assert.equal(pushes.length, 25);
  assert.equal(outcome.archived.length, 25);
  assert.equal(outcome.capped, 5);
  assert.deepEqual(outcome.archived.map((a) => a.name), candidates.slice(0, 25).map((c) => c.name));
});

test("the committed sweep.armStaleBranchArchive row is armed (operator ruling 2026-11-23), read from the checkout's policy", () => {
  const policy = loadPolicy(join(REPO_ROOT, "plan", "policy.yaml"));
  assert.equal(policy.values.sweep.armStaleBranchArchive, true);
  assert.equal(policy.origin["sweep.armStaleBranchArchive"]?.kind, "net-new");
  // The REAL default seam: no override, so the arm is read from <root>/plan/policy.yaml.
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-act-policy-`));
  try {
    mkdirSync(join(root, "plan"));
    const yaml = readFileSync(join(REPO_ROOT, "plan", "policy.yaml"), "utf8");
    writeFileSync(join(root, "plan", "policy.yaml"), yaml);
    assert.deepEqual(pass(["--archive-stale"], { root }).pushes, [ATOMIC_PUSH], "the committed row (true) arms it");
    const shadowYaml = yaml.replace(/(armStaleBranchArchive:\n\s+value: )true/, "$1false");
    assert.notEqual(shadowYaml, yaml);
    writeFileSync(join(root, "plan", "policy.yaml"), shadowYaml);
    assert.deepEqual(pass(["--archive-stale"], { root }).pushes, [], "flipping the row off leaves it in shadow");
    rmSync(join(root, "plan", "policy.yaml"));
    const unreadable = pass(["--archive-stale"], { root });
    assert.deepEqual(unreadable.pushes, [], "an unreadable policy fails closed to shadow");
    assert.ok(unreadable.out.some((l) => l.includes("plan/policy.yaml could not be read")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("against a real remote, the leased atomic push archives and deletes together, refuses a moved branch, and restores", () => {
  const origin = gitRepo({ bare: true, kind: "reap-act-origin" });
  const work = gitRepo({ kind: "reap-act-work" });
  try {
    work.addRemote("origin", origin.dir);
    work.git("push", "-q", "origin", "HEAD:refs/heads/main");
    for (const b of ["run-W1-T1-1", "run-W1-T2-2"]) {
      work.git("commit", "-q", "--allow-empty", "-m", b);
      work.git("push", "-q", "origin", `HEAD:refs/heads/${b}`);
    }
    const sha1 = origin.git("rev-parse", "refs/heads/run-W1-T1-1");
    const staleSha2 = origin.git("rev-parse", "refs/heads/run-W1-T2-2");
    // run-W1-T2-2 gains a commit after the planner read it: the lease must refuse it.
    work.git("commit", "-q", "--allow-empty", "-m", "new work");
    work.git("push", "-q", "origin", "HEAD:refs/heads/run-W1-T2-2");
    const movedSha2 = origin.git("rev-parse", "refs/heads/run-W1-T2-2");
    work.git("fetch", "-q", "origin");
    const exec = (cmd: string, args: string[]) => {
      assert.equal(cmd, "git");
      return work.git(...args);
    };
    const c = (name: string, sha: string): StaleHoldCandidate => ({ name, sha, reason: "credited_sibling_stale", ageMs: 8 * DAY, taskId: "W1-T1" });
    const outcome = runStepsSync(archiveStaleHoldsSteps([c("run-W1-T1-1", sha1), c("run-W1-T2-2", staleSha2)], exec));
    assert.deepEqual(outcome.archived.map((a) => a.name), ["run-W1-T1-1"]);
    assert.deepEqual(outcome.failed.map((f) => f.name), ["run-W1-T2-2"]);
    const refs = origin.git("for-each-ref", "--format=%(refname) %(objectname)");
    assert.ok(!refs.includes("refs/heads/run-W1-T1-1 "), "the archived branch is deleted");
    assert.ok(refs.includes(`refs/rmd-recovery/reaped/run-W1-T1-1/${sha1} ${sha1}`), "its tip is archived");
    assert.ok(refs.includes(`refs/heads/run-W1-T2-2 ${movedSha2}`), "the moved branch is untouched");
    assert.ok(!refs.includes("refs/rmd-recovery/reaped/run-W1-T2-2/"), "and nothing of it is archived");
    // The documented restore line, run as written from the reaping clone (which never had the archive ref).
    const restore = staleHoldRestoreCommand("run-W1-T1-1", sha1).split(" && ").map((cmd) => cmd.split(" "));
    assert.deepEqual(restore.map((argv) => argv.slice(0, 2)), [["git", "fetch"], ["git", "push"]]);
    for (const argv of restore) work.git(...argv.slice(1));
    assert.equal(origin.git("rev-parse", "refs/heads/run-W1-T1-1"), sha1);
  } finally {
    work.cleanup();
    origin.cleanup();
  }
});

const wipeBranch = (n: number) => `run-wt-sbx-1-170000000000${n}`;
const wipeRun = (n: number) => wipeBranch(n).slice(4);

function wipeDispositionPass(opts: {
  armed?: boolean | "absent"; indices?: number[]; measured?: number[]; states?: Record<number, string>;
  freshStates?: Record<number, string>; moved?: number; leaseFails?: number; closeFails?: number;
  readFails?: boolean; listFails?: boolean; malformed?: boolean; duplicatePr?: boolean; staleArchive?: boolean;
  async?: boolean; freshSha?: number; listEmpty?: number; unreadablePolicy?: boolean; rest?: string[];
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}wipe-disposition-`));
  const indices = opts.indices ?? [1, 2, 3];
  const measured = opts.measured ?? indices;
  const calls: string[][] = [];
  const ledgerPath = join(dir, "ledger.ndjson");
  mkdirSync(join(dir, "plan"));
  let yaml = readFileSync(join(REPO_ROOT, "plan", "policy.yaml"), "utf8");
  if (opts.armed === "absent") yaml = yaml.replace(/\n  armWipeTestAttemptDisposition:\n    value: false\n    origin: "net-new"\n/, "");
  else if (opts.armed) yaml = yaml.replace(/(armWipeTestAttemptDisposition:\n    value: )false/, "$1true");
  writeFileSync(join(dir, "plan", "policy.yaml"), yaml);
  if (opts.unreadablePolicy) rmSync(join(dir, "plan", "policy.yaml"));
  const pairs = Array.from({ length: Math.ceil(measured.length / 2) }, (_, i) => ({
    ts: new Date().toISOString(), run_id: `PAIR-${i}`, task_id: "wt-sbx-1", step: "wipetest.pair",
    arm_a_run_id: wipeRun(measured[i * 2]!),
    ...(measured[i * 2 + 1] === undefined ? {} : { arm_b_run_id: wipeRun(measured[i * 2 + 1]!) }),
  }));
  writeFileSync(ledgerPath, pairs.map((p) => JSON.stringify(p)).join("\n") + "\n");
  const state = (n: number) => opts.states?.[n] ?? "open";
  const exec = (cmd: string, args: string[]): string => {
    calls.push([cmd, ...args]);
    if (args[0] === "ls-remote") {
      if (args.includes("refs/rmd-dispatch/*")) return "";
      const single = indices.find((n) => args.includes(`refs/heads/${wipeBranch(n)}`));
      if (single !== undefined) return `${opts.moved === single ? "moved" : `s${single}`}\trefs/heads/${wipeBranch(single)}\n`;
      return `a1\trefs/heads/main\n${indices.map((n) => `s${n}\trefs/heads/${wipeBranch(n)}`).join("\n")}\n`;
    }
    if (args[0] === "for-each-ref") return args.includes("--merged=origin/main") ? "origin/main\n" :
      `origin/main\ta1\t1\n${indices.map((n) => `origin/${wipeBranch(n)}\ts${n}\t1`).join("\n")}\n`;
    if (args[0] === "merge-base") throw new Error("not an ancestor");
    if (args[0] === "grep") throw Object.assign(new Error("exit 1"), { status: 1 });
    if (args[0] === "push" && args.some((a) => a.endsWith(`:${"s" + opts.leaseFails}`))) throw new Error("lease rejected");
    if (cmd === "gh" && args[0] === "pr" && args[1] === "close" && args[2].endsWith(`/${100 + (opts.closeFails ?? 0)}`)) throw new Error("close refused");
    if (cmd === "gh" && args[1]?.includes("head=") && args.includes("--slurp")) {
      if (opts.listFails) throw new Error("fresh listing unavailable");
      const n = indices.find((i) => args[1].includes(wipeBranch(i)))!;
      return JSON.stringify([state(n) === "none" || opts.listEmpty === n ? [] : Array.from({ length: opts.duplicatePr ? 2 : 1 }, () => ({ number: 100 + n }))]);
    }
    if (cmd === "gh" && /\/pulls\/\d+$/.test(args[1] ?? "")) {
      const n = Number(args[1].split("/").at(-1)) - 100;
      if (opts.malformed) return "not json";
      const live = opts.freshStates?.[n] ?? state(n);
      return JSON.stringify({ number: 100 + n, state: live === "merged" ? "closed" : live, merged: live === "merged",
        head: { ref: wipeBranch(n), sha: opts.freshSha === n ? "new-head" : `s${n}`, repo: { full_name: "test/repo" } } });
    }
    if (cmd === "gh" && args[1]?.includes("state=all") && args[1].endsWith("page=1")) return indices.filter((n) => state(n) !== "none")
      .map((n) => `${wipeBranch(n)}\t${state(n) === "merged" ? "closed" : state(n)}\t${state(n) === "merged"}\ts${n}`).join("\n");
    return "";
  };
  const options = { exec, root: dir, ledgerPath, quiet: true, ownerRepo: { owner: "test", repo: "repo" },
    armStaleBranchArchive: opts.staleArchive ?? false, loadPlan: () => ({ tasks: [] }) as never,
    ...(opts.readFails ? { readWipeTestPairRows: () => { throw new Error("pair rows unavailable"); } } : {}) };
  const finish = () => {
    const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    return { calls, rows, act: rows.find((r) => r.step === "wipe_test.attempt_disposition"),
      shadow: rows.find((r) => r.step === "wipe_test.attempt_shadow"),
      closes: calls.filter((c) => c[0] === "gh" && c[1] === "pr" && c[2] === "close"),
      pushes: calls.filter((c) => c[1] === "push") };
  };
  if (opts.async) return import("#src/run-task.js").then(async ({ reapBranchesCommandAsync }) => {
    try { await reapBranchesCommandAsync(opts.rest ?? ["--prune", "--archive-stale"], options); return finish(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  try { reapBranchesCommand(opts.rest ?? ["--prune", "--archive-stale"], options); return finish(); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

// The sync pass has a sync result; the async option additionally exercises the daemon's ledger reader.
const wipePass = (opts: Parameters<typeof wipeDispositionPass>[0] = {}) =>
  wipeDispositionPass(opts) as Exclude<ReturnType<typeof wipeDispositionPass>, Promise<unknown>>;

test("the armed disposition closes only a PR whose attempt a pair row measured, after a fresh state read", () => {
  const { calls, closes, pushes, act } = wipePass({ armed: true, measured: [1, 2] });
  assert.deepEqual(act.closed, [101, 102]);
  assert.deepEqual(act.archived.map((a: { name: string }) => a.name), [wipeBranch(1), wipeBranch(2)]);
  assert.equal(closes.length, 2);
  assert.equal(pushes.length, 2);
  for (const n of [1, 2]) {
    const read = calls.findIndex((c) => c[0] === "gh" && c[2] === `repos/test/repo/pulls/${100 + n}`);
    const close = calls.indexOf(closes[n - 1]);
    assert.ok(read >= 0 && read < close && close < calls.indexOf(pushes[n - 1]));
    assert.ok(calls[read].includes("Cache-Control: no-cache"));
    assert.match(closes[n - 1].at(-1)!, new RegExp(`${wipeRun(1)}, ${wipeRun(2)}`));
  }
  const stale = wipePass({ armed: true, indices: [1, 2], freshStates: { 1: "merged" } });
  assert.deepEqual(stale.act.failed.map((f: { name: string }) => f.name), [wipeBranch(1)]);
  assert.deepEqual(stale.act.closed, [102], "one stale PR does not block the next attempt");
  assert.deepEqual(stale.act.archived.map((a: { name: string }) => a.name), [wipeBranch(2)]);
});

test("the armed disposition never closes or deletes an unmeasured attempt", () => {
  for (const armed of [false, true]) for (const state of ["open", "closed", "none", "merged"]) {
    const run = wipePass({ armed, measured: [1], indices: [1, 2], states: { 2: state }, staleArchive: true,
      rest: armed ? ["--prune", "--archive-stale"] : ["--archive-stale"] });
    assert.equal(run.shadow.unmeasured, 1);
    assert.ok(run.pushes.every((c) => !c.some((arg) => arg.includes(wipeBranch(2)))));
    assert.ok(run.closes.every((c) => !c.some((arg) => arg.endsWith("/102"))));
    assert.deepEqual(run.act?.archived.map((a: { name: string }) => a.name) ?? [], armed ? [wipeBranch(1)] : []);
  }
  const failedRead = wipePass({ armed: true, readFails: true });
  assert.equal(failedRead.shadow.measured, 0);
  assert.match(failedRead.shadow.pair_read_error, /pair rows unavailable/);
  assert.deepEqual([failedRead.closes, failedRead.pushes, failedRead.act.archived], [[], [], []]);
});

test("the armed disposition disposes at most two attempts per pass", async () => {
  const first = await wipeDispositionPass({ armed: true, indices: [1, 2, 3, 4, 5], async: true });
  assert.equal(first.act.capped, 3);
  assert.deepEqual(first.act.archived.map((a: { name: string }) => a.name), [wipeBranch(1), wipeBranch(2)]);
  assert.equal(first.closes.length, 2);
  assert.equal(first.pushes.length, 2);
  const next = wipePass({ armed: true, indices: [3, 4, 5] });
  assert.equal(next.act.capped, 1);
  assert.deepEqual(next.act.archived.map((a: { name: string }) => a.name), [wipeBranch(3), wipeBranch(4)]);
  const failed = wipePass({ armed: true, indices: [1, 2, 3], moved: 1 });
  assert.equal(failed.act.capped, 1);
  assert.deepEqual(failed.act.closed, [102]);
  assert.deepEqual(failed.act.failed.map((f: { name: string }) => f.name), [wipeBranch(1)]);
});

test("a disposed attempt tip is archived under refs/rmd-recovery/reaped before its branch is deleted", async () => {
  const { pushes, act } = wipePass({ armed: true, indices: [1, 2], states: { 1: "closed", 2: "none" } });
  for (const n of [1, 2]) {
    assert.deepEqual(pushes[n - 1], ["git", "push", "--atomic", `--force-with-lease=refs/heads/${wipeBranch(n)}:s${n}`,
      "origin", `s${n}:refs/rmd-recovery/reaped/${wipeBranch(n)}/s${n}`, `:refs/heads/${wipeBranch(n)}`]);
  }
  assert.deepEqual(act.archived.map((a: { reason: string }) => a.reason), ["wipe_test_measured", "wipe_test_measured"]);
  assert.deepEqual(act.closed, [], "closed PRs and attempts with no PR need no close");
  const refused = wipePass({ armed: true, indices: [1, 2], leaseFails: 1 });
  assert.deepEqual(refused.act.archived.map((a: { name: string }) => a.name), [wipeBranch(2)]);
  assert.match(refused.act.failed[0].error, /lease rejected/);
  const { planMeasuredWipeTestAttemptDisposition } = await import("#src/lib/wipe-test.js");
  const { disposeMeasuredWipeTestAttemptsSteps } = await import("#src/lib/branch-reaper.js");
  const origin = gitRepo({ bare: true, kind: "wipe-disposition-origin" });
  const work = gitRepo({ kind: "wipe-disposition-work" });
  try {
    work.addRemote("origin", origin.dir);
    work.git("push", "-q", "origin", "HEAD:refs/heads/main");
    const shaByName = new Map<string, string>();
    for (const n of [1, 2]) {
      work.git("commit", "-q", "--allow-empty", "-m", `attempt ${n}`);
      const sha = work.git("rev-parse", "HEAD");
      work.git("push", "-q", "origin", `HEAD:refs/heads/${wipeBranch(n)}`);
      shaByName.set(wipeBranch(n), sha);
    }
    const candidates = planMeasuredWipeTestAttemptDisposition({
      branches: [1, 2].map((n) => ({ name: wipeBranch(n), prState: "none" })), shaByName,
      pairRows: [{ step: "wipetest.pair", arm_a_run_id: wipeRun(1), arm_b_run_id: wipeRun(2) }],
    });
    const outcome = runStepsSync(disposeMeasuredWipeTestAttemptsSteps(candidates, "test", "repo",
      (cmd, args) => cmd === "git" ? work.git(...args) : "[[]]"));
    assert.deepEqual(outcome.failed, []);
    assert.equal(outcome.archived.length, 2);
    const refs = origin.git("for-each-ref", "--format=%(refname) %(objectname)");
    for (const a of outcome.archived) {
      assert.ok(refs.includes(`${a.archive_ref} ${a.sha}`));
      assert.ok(!refs.includes(`refs/heads/${a.name} `));
      const restore = staleHoldRestoreCommand(a.name, a.sha).split(" && ").map((cmd) => cmd.split(" "));
      for (const argv of restore) work.git(...argv.slice(1));
      assert.equal(origin.git("rev-parse", `refs/heads/${a.name}`), a.sha);
    }
  } finally { work.cleanup(); origin.cleanup(); }
});

test("the wipe-test attempt disposition is off by default and ledgers only the shadow", () => {
  const policy = loadPolicy(join(REPO_ROOT, "plan", "policy.yaml"));
  assert.equal(policy.values.sweep.armWipeTestAttemptDisposition, false);
  assert.equal(policy.origin["sweep.armWipeTestAttemptDisposition"].kind, "net-new");
  for (const armed of [false, "absent"] as const) {
    const run = wipePass({ armed, indices: [1, 2], staleArchive: true });
    assert.deepEqual(run.rows.filter((r) => r.step.startsWith("wipe_test.")).map((r) => r.step), ["wipe_test.attempt_shadow"]);
    assert.equal(run.shadow.measured, 2);
    assert.deepEqual([run.closes, run.pushes], [[], []]);
    for (const measured of [[], [1]]) {
      const ordinary = wipePass({ armed, indices: [1], measured, states: { 1: "closed" }, staleArchive: true });
      assert.deepEqual(ordinary.closes, []);
      assert.deepEqual(ordinary.rows.filter((r) => r.step.startsWith("wipe_test.")).map((r) => r.step), ["wipe_test.attempt_shadow"]);
      assert.deepEqual(ordinary.rows.find((r) => r.step === "branch_reap.pruned")?.deleted_branches, [wipeBranch(1)],
        "with the disposition off, ordinary --prune still deletes a closed-unmerged PR head");
      assert.deepEqual(ordinary.pushes, [["git", "push", "origin", "--delete", wipeBranch(1)]],
        "the existing prune path performs the deletion");
    }
  }
  for (const opts of [{ unreadablePolicy: true }, { rest: [] }]) {
    const run = wipePass({ armed: true, ...opts });
    assert.equal(run.act, undefined);
    assert.deepEqual([run.closes, run.pushes], [[], []]);
  }
});

test("a refused measured attempt records its cause and preserves the next attempt's disposition", () => {
  for (const opts of [{ moved: 1 }, { closeFails: 1 }, { freshStates: { 1: "closed" } }, { freshSha: 1 }, { listEmpty: 1 }]) {
    const run = wipePass({ armed: true, indices: [1, 2], ...opts });
    assert.deepEqual(run.act.failed.map((f: { name: string }) => f.name), [wipeBranch(1)]);
    assert.deepEqual(run.act.archived.map((a: { name: string }) => a.name), [wipeBranch(2)]);
  }
  for (const opts of [{ listFails: true }, { malformed: true }, { duplicatePr: true }]) {
    const run = wipePass({ armed: true, indices: [1], ...opts });
    assert.equal(run.act.failed.length, 1);
    assert.deepEqual([run.closes, run.pushes, run.act.archived], [[], [], []]);
  }
});
