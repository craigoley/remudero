/**
 * W1-T19778 — a light pass goes on without one pull request's walk that never settles, and that walk changes nothing when
 * it wakes up. On 2026-12-28 two such walks kept core from starting any repair or safety ruling for hours.
 *
 * The hung walk is the real light pass around an `arm` the test holds. What it does on waking goes through the real
 * boundaries: a `gh` child, a git push to a local origin, a worker's admission and the risk judge's own ruling row.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ghExec, ghTextAsync } from "#src/lib/github-transport.js";
import { importClosureAt } from "#src/lib/import-closure.js";
import { LeavableWork } from "#src/lib/left-behind-work.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { workerSpawnRetiredBy } from "#src/lib/worker-provider.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { detachSweepAction, riskJudgeHandedOffHead, runSweepLightPass, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-28T21:26:31.000Z");
const LIMIT_MS = 40;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const until = async (seen: () => boolean, what: string) => {
  for (let i = 0; i < 2_000; i++) {
    if (seen()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(what);
};
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

function passed(prNumber: number): OpenPrView {
  return { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha: `head-${prNumber}`,
    reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, mergeable: true, mergeState: "clean",
    lastActivityAt: new Date(NOW - 60_000).toISOString(), createdAt: new Date(NOW - 600_000).toISOString() };
}

/** The review each fixture head already passed, which the arm asks for. */
const reviewed = [9101, 9102, 9111, 9112, 9121, 9131, 9132].flatMap((n) => [`head-${n}`, ...(n === 9121 ? ["head-pushed-by-the-action"] : [])].map((head_sha) =>
  ({ ts: new Date(NOW - 120_000).toISOString(), run_id: "REVIEW", task_id: `W1-T${n}`, step: "review.posted", pr_number: n,
    pr_url: `https://github.com/o/r/pull/${n}`, head_sha, state: "success", capped: false })));

function harness(arm: SweepDeps["arm"], extra: Partial<SweepDeps> = {}) {
  const logged: Array<Record<string, unknown> & { step: string }> = [];
  const rows: Array<Record<string, unknown>> = [];
  const deps: SweepDeps = {
    ledgerPath: "/unused", runId: "W1-T19778", now: () => NOW, readLedger: () => reviewed, readLedgerUnion: () => ({ complete: true, lines: reviewed }), actionable: (d) => d === "mergeable",
    readMainTip: async () => "main", readLiveStateAtAct: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }), appendLine: (_path, row) => { rows.push(row); },
    readActiveWorkerCount: () => 0, close: () => {}, dispatchFix: () => {}, escalate: () => {}, postReview: async () => {},
    log: (step, fields) => { logged.push({ step, ...fields }); }, lightPassWalkLimitMs: LIMIT_MS, arm, ...extra,
  };
  return { deps, logged, rows, left: () => logged.filter((row) => row.step === "sweep.light_pass.walk_left_behind") };
}

const judge = (pr: OpenPrView, log: (step: string, extra?: Record<string, unknown>) => void) => riskJudgeHandedOffHead(() => ({
  input: { change: { title: "t", description: pr.prUrl, diff: "" } as never, gatesState: {}, planContext: { taskId: pr.taskId } },
  orchestrator: { judge: async () => ({ verdict: "low" as const, confidence: 0.95, reasons: ["harmless"] }), escalate: () => "", log },
}))(pr);

/** Every way a walk can change something, through its real boundary; each entry is what happened. */
async function tryEverything(clone: string, pr: OpenPrView, rulings: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const attempt = async (name: string, act: () => unknown) => {
    try { await act(); out[name] = "done"; } catch (error) { out[name] = (error as Error).name; }
  };
  await attempt("merge", () => ghTextAsync(["pr", "merge", String(pr.prNumber), "--squash"]));
  await attempt("merge at once", () => ghExec(["pr", "merge", String(pr.prNumber), "--squash"], { encoding: "utf8" }));
  await attempt("push", () => hostWorktreeGitAsync(clone, ["push", "origin", "HEAD:refs/heads/late"]));
  await attempt("push at once", () => hostWorktreeGit(clone, ["push", "origin", "HEAD:refs/heads/late-sync"]));
  await attempt("ruling", async () => {
    await judge(pr, (step) => { if (step === "risk_judge.decision") rulings.push(step); });
  });
  out.worker = workerSpawnRetiredBy() === undefined ? "may start" : "refused";
  out.read = await ghTextAsync(["pr", "view", String(pr.prNumber)]).then(() => "done", (error: Error) => error.name);
  return out;
}

async function lateWalk(t: TestContext, leaveIt: boolean) {
  const origin = gitRepo({ scope: t });
  const { origin: bare, clone } = originWithClone(join(origin.dir, "clone"), { scope: t });
  return withGhShim([{ when: "pr ", stdout: "ok\n" }], async (shim) => {
    const wakes = gate();
    const rulings: string[] = [];
    let did: Record<string, string> | undefined;
    const pr = passed(leaveIt ? 9101 : 9102);
    const h = harness(async () => {
      await wakes.opened;
      did = await tryEverything(clone.dir, pr, rulings);
    }, leaveIt ? {} : { lightPassWalkLimitMs: 60_000 });
    const pass = runSweepLightPass([pr], h.deps);
    if (leaveIt) await pass;
    wakes.open();
    await until(() => did !== undefined, "the walk did not wake up");
    await pass;
    const branches = bare.git("for-each-ref", "--format=%(refname:short)").split("\n").filter((ref) => ref.startsWith("late"));
    return { did, rulings, branches, merges: shim.calls().filter((call) => call.startsWith("pr merge")), h };
  });
}

test("W1-T19778: a walk that wakes up after its pass went on can't push, rule, merge or start a worker", async (t) => {
  const late = await lateWalk(t, true);
  assert.deepEqual(late.did, { merge: "LeftBehindWorkError", "merge at once": "LeftBehindWorkError", push: "LeftBehindWorkError",
    "push at once": "LeftBehindWorkError", ruling: "LeftBehindWorkError", worker: "refused", read: "done" });
  assert.deepEqual([late.merges, late.branches, late.rulings], [[], [], []], "nothing reached GitHub, the origin or the ledger");
  assert.equal(late.h.left().length, 1);

  const inTime = await lateWalk(t, false);
  assert.deepEqual(inTime.did, { merge: "done", "merge at once": "done", push: "done", "push at once": "done", ruling: "done",
    worker: "may start", read: "done" }, "the same walk, still waited for, does all of it");
  assert.deepEqual([inTime.merges.length, inTime.branches.length, inTime.rulings.length], [2, 2, 1]);
  assert.deepEqual(inTime.h.left(), []);
});

test("W1-T19778: a light pass goes on without the walk that hangs, says so in a row, and the next pass walks that pull request again", async () => {
  const never = gate();
  const walked: number[] = [];
  let hang = true;
  const h = harness(async (pr) => {
    walked.push(pr.prNumber);
    if (pr.prNumber === 9111 && hang) await never.opened;
  });
  const summaries = await runSweepLightPass([passed(9111), passed(9112)], h.deps);
  assert.deepEqual([...walked].sort(), [9111, 9112], "the healthy pull request is walked in the same pass");
  const [row, ...more] = h.left();
  assert.deepEqual(more, []);
  assert.equal(row?.pr_number, 9111);
  assert.equal(row?.still_acting, false);
  assert.equal(row?.limit_ms, LIMIT_MS);
  assert.ok(Number(row?.waited_ms) >= LIMIT_MS - 5);
  assert.match(JSON.stringify(summaries), /went on without this pull request's walk/);

  hang = false;
  walked.length = 0;
  await runSweepLightPass([passed(9111)], h.deps);
  assert.deepEqual(walked, [9111], "the pull request isn't lost: the next pass walks it");
  assert.equal(h.left().length, 1);

  never.open();
});

test("W1-T19778: while an action of the walk still runs, no second walk acts on that pull request, whatever its head", async () => {
  const never = gate();
  const action = gate();
  const walked: string[] = [];
  let hang = true;
  const h = harness(async (pr) => {
    walked.push(pr.headSha);
    if (!hang) return;
    detachSweepAction(action.opened, { actionKind: "light-pass-action", taskId: "W1-T9121" });
    await never.opened;
  });
  await runSweepLightPass([passed(9121)], h.deps);
  assert.equal(h.left()[0]?.still_acting, true);
  hang = false;
  await runSweepLightPass([passed(9121)], h.deps);
  await runSweepLightPass([{ ...passed(9121), headSha: "head-pushed-by-the-action" }], h.deps);
  assert.deepEqual(walked, ["head-9121"], "the older walk still owns the pull request");
  assert.match(String(h.rows.findLast((row) => row.step === "sweep.disposed")?.reason), /an action of it still runs/);

  action.open();
  await settle(); await settle(); await settle();
  await runSweepLightPass([passed(9121)], h.deps);
  assert.deepEqual(walked, ["head-9121", "head-9121"], "its last action ended, so the next pass walks it");
  never.open();
});

test("W1-T19778: a pass its daemon went on without leaves its walks too, and starts none", async () => {
  const never = gate();
  let walked = 0;
  const h = harness(async () => { walked++; await never.opened; }, { lightPassWalkLimitMs: 60_000 });
  const pass = new LeavableWork();
  const running = pass.run(() => runSweepLightPass([passed(9131)], h.deps));
  await until(() => walked === 1, "the walk did not start");
  pass.leave("its daemon went on");
  await running;
  assert.equal(h.left().length, 1);
  await assert.rejects(pass.run(() => runSweepLightPass([passed(9132)], h.deps)), { name: "LeftBehindWorkError" });
  assert.equal(walked, 1);
  never.open();
});

test("W1-T19778: an import graph that is never read fails its askers, and the next asker reads it afresh", async () => {
  const sha = "a".repeat(40);
  let reads = 0;
  const hung = () => { reads++; return new Promise<string>(() => {}); };
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    const askers = [importClosureAt("/r-19778", hung, [sha], ["test/a.test.ts"], 20), importClosureAt("/r-19778", hung, [sha], ["test/a.test.ts"], 20)];
    for (const asker of askers) await assert.rejects(asker, /was not read within 20ms/);
    assert.equal(reads, 1, "both asked for the one shared read");
    const read = async (args: string[]) => args[0] === "ls-tree" ? "test/a.test.ts\nsrc/b.ts\n" : `${sha}:test/a.test.ts:import ${JSON.stringify("#src/b.js")};\n`;
    const closure = await importClosureAt("/r-19778", read, [sha], ["test/a.test.ts"], 5_000);
    assert.deepEqual([...closure.get("test/a.test.ts")!].sort(), ["src/b.ts", "test/a.test.ts"]);
  } finally {
    clearInterval(keepAlive);
  }
});
