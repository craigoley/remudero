/**
 * W1-T7747 — THE SWEEP'S EFFECTS CALL GITHUB OFF THE DAEMON LOOP.
 *
 * On 2026-10-10 the synchronous `gh` transport held the core daemon's loop 13 times (worst 5.1 s), and the
 * armed-idle direct merge held it for up to 2.7 s. Each behaviour test here drives the production transport against
 * a stub `gh` with every synchronous child primitive trapped to throw, so an effect that still spawns synchronously
 * cannot answer. The same tests drive each effect's refusal, so a converted read keeps its outcome.
 */
// @source-text-subject: src/lib/sweep.ts — one claim is that no direct synchronous call is left anywhere in
// buildSweepEffects, including paths no single execution drives; the same shape as the daemon-loop spawn census.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { mergeDirectViaRestAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import type { Config } from "#src/lib/config.js";
import { LIVE_WRITE_SENTINEL_TOKEN, LiveWriteBlockedError, withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { Plan } from "#src/lib/plan.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type BuildSweepEffectsDeps, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { loopCensusFunctions } from "#test/helpers/daemon-loop-walk.js";
import { ghShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { removeGithubReadGap } from "#test/helpers/no-github-read-gap.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "7747".repeat(10);
const MOVED = "a".repeat(40);
const TASK = "W1-T7747";
const BRANCH = `run-${TASK}-1798783294599`;
const PR_URL = "https://github.com/acme/remudero/pull/7747";
const PULL = "repos/acme/remudero/pulls/7747";

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: 7747, prUrl: PR_URL, taskId: TASK, headSha: HEAD, headRefName: BRANCH, autoMergeArmed: true,
    reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date().toISOString(), ...over } as OpenPrView;
}

/** The pull row GitHub answers with; each test overrides what it is about. */
function livePull(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ state: "open", merged: false, draft: false, auto_merge: {}, head: { ref: BRANCH, sha: HEAD },
    base: { ref: "main" }, user: { login: "remudero-fleet[bot]" }, title: "feat: fixture", body: "",
    mergeable: true, mergeable_state: "blocked", ...over });
}

/** Run `call` with every synchronous child primitive throwing, and name each one that was reached. */
async function withSyncSpawnsTrapped<T>(call: () => T | Promise<T>): Promise<{ value: T; trapped: string[] }> {
  const names = ["execFileSync", "spawnSync", "execSync"] as const;
  const originals = names.map((name) => childProcess[name]);
  const trapped: string[] = [];
  for (const name of names) {
    Object.assign(childProcess, { [name]: (file: unknown, args: unknown) => {
      const spawned = `${name} ${String(file)} ${Array.isArray(args) ? args.join(" ") : ""}`;
      trapped.push(spawned);
      throw new Error(`synchronous spawn on the daemon loop: ${spawned}`);
    } });
  }
  syncBuiltinESMExports();
  try {
    return { value: await call(), trapped };
  } finally {
    names.forEach((name, index) => Object.assign(childProcess, { [name]: originals[index] }));
    syncBuiltinESMExports();
  }
}

/** The real effects over a stub `gh`: no JSON seam is injected, so every call takes the production transport. */
function fixture(t: TestContext, routes: GhShimRoute[], over: Partial<BuildSweepEffectsDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "rmd-t7747-"));
  mkdirSync(join(root, "state", "inflight"), { recursive: true });
  // The arm reads both verdicts here: a review passed this head, and the risk judge let it go.
  const ts = new Date().toISOString();
  const ledger = writeLedger([
    { ts, step: "review.posted", run_id: "review", task_id: TASK, head_sha: HEAD, state: "success", capped: false, plan_only: false, proof_exec: ["executed_pass"] },
    { ts, step: "risk_judge.decision", run_id: "judge", task_id: TASK, pr_number: 7747, pr_url: PR_URL, head_sha: HEAD, action: "proceed" },
  ], { scope: t });
  const shim = ghShim(routes, { kind: "t7747-gh" });
  setProcessEnv(t, { PATH: `${shim.dir}:${process.env.PATH}`, RMD_GH_CACHE_HOME: shim.dir });
  const restoreGap = removeGithubReadGap();
  t.after(() => {
    restoreGap();
    for (const dir of [root, shim.dir]) rmSync(dir, { recursive: true, force: true });
  });
  const logs: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const task = { id: TASK, title: "fixture", files: [], acceptance: [], verify: "auto", status: "queued", risk: "low" };
  const deps = {
    owner: "acme", repo: "remudero", localRepoName: "remudero", repoRoot: REPO_ROOT,
    config: { root, claudeBin: "/bin/true" } as Config, ledgerPath: ledger.path, runId: "SWEEP-T7747",
    plan: { tasks: [task], byId: new Map([[TASK, task]]) } as unknown as Plan, policy: DEFAULT_SWEEP_POLICY,
    log: (step: string, fields: Record<string, unknown> = {}) => { logs.push({ step, fields }); },
    armSessionPrsOverride: true, spawnWallClockBoundMsOverride: 1, ...over,
  } as BuildSweepEffectsDeps;
  return { effects: buildSweepEffects(deps), shim, logs, root };
}

const ARM_ROUTES: GhShimRoute[] = [
  { when: "/pulls/7747/merge", stdout: '{"merged":true}' },
  { when: "/files", stdout: '[{"filename":"src/example.ts"}]' },
  { when: "/compare/", stdout: '{"behind_by":0}' },
  { when: "/rules/branches/main", stdout: "[]" },
];

test("W1-T7747: the armed-idle direct merge awaits the async transport with the head sha pinned and no sync spawn", async (t) => {
  const f = fixture(t, [...ARM_ROUTES, { when: "/pulls/7747", stdout: livePull() }]);
  const merges = () => f.shim.calls().filter((call) => call.includes("/pulls/7747/merge"));

  const merged = await withSyncSpawnsTrapped(() => withLiveWritesAllowed(() => f.effects.arm(view(), "armed-idle", [])));
  assert.deepEqual(merged.trapped, []);
  assert.equal(merged.value, "direct-merged", JSON.stringify(f.logs));
  assert.equal(merges().length, 1);
  assert.ok(merges()[0]!.includes(`-f sha=${HEAD}`), merges()[0]);

  // The pin refuses on GitHub's side: a 409 for a moved head is reported as a failed merge, never as a landed one.
  f.shim.addRoute({ when: "/pulls/7747/merge", stderr: "gh: Head branch was modified. Review and try the merge again. (HTTP 409)", exit: 1 });
  const refused = await withSyncSpawnsTrapped(() => withLiveWritesAllowed(() => f.effects.arm(view(), "armed-idle", [])));
  assert.deepEqual(refused.trapped, []);
  assert.notEqual(refused.value, "direct-merged");
  assert.ok(merges().length > 1 && merges().every((call) => call.includes(`-f sha=${HEAD}`)), "no attempt drops the pin");
});

test("W1-T7747: the armed-idle head and merge-queue reads await the async transport with sync spawns trapped", async (t) => {
  let idle: ArmDeps<true> | undefined;
  const f = fixture(t, [
    { when: "/rules/branches/main", stdout: '[{"type":"merge_queue"}]' },
    { when: "/pulls/7747", stdout: livePull() },
  ], { armImpl: (_url, _task, deps) => { idle = deps; return "armed"; } });
  await f.effects.arm(view(), "armed-idle", []);
  assert.ok(idle?.headSha && idle.mergeQueue, "the armed-idle deps reach the arm");

  const open = await withSyncSpawnsTrapped(async () =>
    [await idle!.headSha(PR_URL), await idle!.mergeQueue!(PR_URL), await f.effects.mergeQueue!(PR_URL)]);
  assert.deepEqual(open.trapped, []);
  assert.deepEqual(open.value, [HEAD, true, true]);

  for (const change of [{ state: "closed" }, { auto_merge: null }, { head: { ref: BRANCH, sha: MOVED } }]) {
    f.shim.addRoute({ when: "/pulls/7747", stdout: livePull(change) });
    const { trapped } = await withSyncSpawnsTrapped(() => assert.rejects(async () => idle!.headSha(PR_URL),
      /armed-idle PR is no longer open and armed at the observed head/, JSON.stringify(change)));
    assert.deepEqual(trapped, []);
  }
});

test("W1-T7747: the sweep effects reach gh for plan-gate, fix dispatch, stack prerequisite and ratchet head with sync spawns trapped", async (t) => {
  const rollup = [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }];
  const failures = [{ name: "ci", logTail: "red at the head" }];
  const rollupsJudged: unknown[] = [];
  let metadataMoved: string | undefined;
  let rung: { fetchCiFailures: (url: string) => Promise<unknown>; readCiRollup: (url: string) => Promise<unknown> } | undefined;
  const tree = { worktreePath: "" };
  const f = fixture(t, [
    { when: "PATCH", stdout: "{}" },
    { when: "/rerun", stdout: "{}" },
    { when: "statusCheckRollup", stdout: JSON.stringify({ statusCheckRollup: rollup }) },
    { when: "headRefName,headRefOid,body", stdout: JSON.stringify({ headRefName: BRANCH, headRefOid: HEAD, body: "", files: [] }) },
    { when: "/pulls/7746", stdout: JSON.stringify({ state: "open", merged: false }) },
    { when: "/pulls/7747", stdout: livePull({ head: { ref: "ci-friction-garden-1791084979333", sha: HEAD } }) },
  ], {
    dispatchFixPreflightStandDownImpl: async () => undefined,
    fetchPrDiffFilesImpl: async () => ["plan/tasks.d/fixture.yaml"],
    fixBranchClaimKeyImpl: () => "t7747-claim",
    materializePlanRoundWorktreeImpl: () => tree,
    restRollupForImpl: async () => rollup,
    fetchCiFailuresImpl: (_owner: string, _repo: string, judged: unknown) => { rollupsJudged.push(judged); return failures; },
    runPlanScopedFixRoundImpl: async (input: { deps: { updateMetadata: (m: { title: string; body: string }) => Promise<void> } }) => {
      await input.deps.updateMetadata({ title: "chore(plan): corrected", body: "corrected body" });
      f.shim.addRoute({ when: "/pulls/7747", stdout: livePull({ head: { ref: "ci-friction-garden-1791084979333", sha: MOVED } }) });
      await input.deps.updateMetadata({ title: "chore(plan): never written", body: "" }).catch((error: Error) => { metadataMoved = error.message; });
      return { outcome: "pushed", headSha: HEAD };
    },
    registeredWorktreeOwnerImpl: () => undefined,
    registeredOwnerRecovery: { capture: () => undefined, remove: () => undefined },
    reloadPlanForFixImpl: () => undefined,
    createFixRungWorktreeImpl: () => undefined,
    captureWorktreeSnapshotImpl: () => ({ headSha: HEAD }),
    worktreeRemoveImpl: () => {}, reviewWorktreeRemoveImpl: () => {},
    openTaskIdsFromPlanImpl: () => new Set<string>(),
    readPackageScriptsImpl: () => ({}),
    readRequiredContextsImpl: () => ["ci"],
    buildFixRungDispatchArgsImpl: () => ({}),
    runFixRungImpl: async (args: { deps: typeof rung }) => { rung = args.deps; return { outcome: "stood_down", strikes: 0, retriggers: 0 }; },
  } as unknown as Partial<BuildSweepEffectsDeps>);
  tree.worktreePath = join(f.root, "tree");
  const calls = (needle: string) => f.shim.calls().filter((call) => call.includes(needle));

  // The plan-gate round: its live read, its re-read before the write, and the metadata write.
  const plan = await withSyncSpawnsTrapped(() => withLiveWritesAllowed(() =>
    f.effects.dispatchPlanGateRound!(view({ headRefName: "ci-friction-garden-1791084979333", taskId: undefined }))));
  assert.deepEqual(plan.trapped, []);
  assert.equal(plan.value.outcome, "pushed", plan.value.reason);
  assert.equal(metadataMoved, "the filing head moved before the metadata write");
  assert.equal(calls("PATCH").length, 1);
  assert.ok(calls("PATCH")[0]!.startsWith(`api -X PATCH ${PULL} -f title=chore(plan): corrected -f body=corrected body`));

  // The fix dispatch: its head lookup, then the two check readers its rung asks for.
  f.shim.addRoute({ when: "/pulls/7747", stdout: livePull() });
  const red = view({ autoMergeArmed: false, reviewState: "failure", checksState: "red", mergeState: "clean" } as Partial<OpenPrView>);
  const fix = await withSyncSpawnsTrapped(async () => {
    await f.effects.dispatchFix(red, { ciFailures: failures } as never);
    assert.ok(rung, `the dispatch reaches the rung: ${JSON.stringify(f.logs)}`);
    return [await rung.fetchCiFailures(PR_URL), await rung.readCiRollup(PR_URL)];
  });
  assert.deepEqual(fix.trapped, []);
  assert.deepEqual(fix.value, [failures, rollup]);
  assert.deepEqual(rollupsJudged.at(-1), rollup, "the failures are read for the rollup the transport returned");

  // The stack prerequisite: an open parent blocks, and a parent that cannot be read is never permission.
  const child = view({ body: "Stacked on #7746" } as Partial<OpenPrView>);
  const blocked = await withSyncSpawnsTrapped(() => f.effects.stackPrerequisite!(child));
  assert.deepEqual(blocked.trapped, []);
  assert.equal(blocked.value.state, "blocked");
  assert.deepEqual(blocked.value.openParentNumbers, [7746]);
  f.shim.addRoute({ when: "/pulls/7746", stderr: "gh: Not Found (HTTP 404)", exit: 1 });
  const unread = await withSyncSpawnsTrapped(() => f.effects.stackPrerequisite!(child));
  assert.deepEqual(unread.trapped, []);
  assert.equal(unread.value.state, "unreadable");

  // The ratchet repair's live head: unread and moved each decline by name.
  for (const [route, reason] of [
    [{ stderr: "gh: Bad Gateway (HTTP 502)", exit: 1 }, "live_head_unreadable"],
    [{ stdout: JSON.stringify({ headRefName: BRANCH, headRefOid: MOVED, body: "" }) }, "live_head_changed"],
  ] as const) {
    f.shim.addRoute({ when: "headRefName,headRefOid,body", ...route });
    const ratchet = await withSyncSpawnsTrapped(() => f.effects.repairRecordableRatchet!(red, ["comment-load-ratchet"]));
    assert.deepEqual(ratchet.trapped, []);
    assert.equal(ratchet.value, false);
    assert.equal(f.logs.at(-1)!.fields.reason, reason);
  }

  // The plan repair's title write, and the re-run of the job that failed on the old title.
  const retitle = await withSyncSpawnsTrapped(() => withLiveWritesAllowed(() =>
    f.effects.repairPlanPr!(view(), { action: "retitle", title: "feat(plan): fixture", jobId: 77 } as never)));
  assert.deepEqual(retitle.trapped, []);
  assert.deepEqual(retitle.value, { outcome: "retitled" });
  assert.equal(calls(`PATCH ${PULL} -f title=feat(plan): fixture`).length, 1);
  assert.equal(calls("actions/jobs/77/rerun").length, 1);
});

test("W1-T7747: the sweep awaits a stack prerequisite before it dispatches a fix or leaves an arm standing", async (t) => {
  const swept = async (stackPrerequisite: NonNullable<SweepDeps["stackPrerequisite"]>, over: Partial<OpenPrView>) => {
    const { path: ledgerPath } = writeLedger([], { scope: t });
    const fixed: number[] = [];
    const withdrawn: number[] = [];
    await runSweep([view({ checksState: "red", reviewState: "failure", autoMergeArmed: false,
      unmetCriteria: [{ criterionIndex: 1, claim: "c", proof: "p", reason: "unmet" }] as never, ...over })], {
      arm: () => "armed", close: () => {}, escalate: () => {}, dispatchFix: (pr) => { fixed.push(pr.prNumber); },
      withdrawStackAutoMerge: (pr) => { withdrawn.push(pr.prNumber); return "disarmed"; },
      stackPrerequisite, ledgerPath, runId: "SWEEP-T7747", readLedgerUnion: () => ({ complete: false, lines: [] }),
    });
    return { fixed, withdrawn };
  };
  const blocked = async () => ({ state: "blocked" as const, parentNumbers: [7746], openParentNumbers: [7746] });
  const ready = async () => ({ state: "ready" as const, parentNumbers: [7746] });
  assert.deepEqual((await swept(blocked, {})).fixed, [], "an open parent holds the fix round");
  assert.deepEqual((await swept(ready, {})).fixed, [7747]);
  assert.deepEqual((await swept(async () => { throw new Error("unread"); }, {})).fixed, [7747], "a failed read is no hold");
  const armed = { autoMergeArmed: true, checksState: "pending", unmetCriteria: [] } as Partial<OpenPrView>;
  assert.deepEqual((await swept(blocked, armed)).withdrawn, [7747], "an armed child of an open parent is disarmed");
  assert.deepEqual((await swept(async () => { throw new Error("unread"); }, armed)).withdrawn, [7747], "an unread stack is never permission to merge");
  assert.deepEqual((await swept(ready, armed)).withdrawn, []);
});

/** Where the synchronous readers appear in one code-only body: called here, or handed to a callee as its reader. */
function syncGhSites(body: string): { direct: string[]; handed: string[] } {
  const reader = "(?:ghJsonForBuild|ghJson|ghExec|ghExecFile)";
  const direct = [...body.matchAll(new RegExp(`.*(?<![\\w$.])${reader}\\(.*`, "g"))].map((m) => m[0].trim());
  const handed = [...body.matchAll(new RegExp(`(?:([\\w$]+)\\((?:[^()]*,\\s*)?|(?:readJson:\\s*))${reader}(?=\\s*[,)])`, "g"))]
    .map((m) => m[1] ?? "readJson:");
  return { direct, handed };
}

test("W1-T7747: buildSweepEffects makes no direct sync gh call outside the seam-passing sites", () => {
  const build = loopCensusFunctions().find((fn) => fn.name === "buildSweepEffects" && fn.file === "src/lib/sweep.ts");
  assert.ok(build, "the walk must find buildSweepEffects");
  const sites = syncGhSites(build.body);
  assert.deepEqual(sites.direct, [], "await ghOffLoop instead");
  // Each of these hands the synchronous reader to a synchronous callee in another module, which needs its own task.
  assert.deepEqual(sites.handed.sort(), ["createPlanPrRest", "fetchWorkflowRunObservationsForBuild", "probeExistingPlanPr", "probeExistingPlanPr", "readJson:"]);

  // Falsifier on the real body: one converted site put back is named.
  const reverted = syncGhSites(build.body.replace("await ghOffLoop(", "ghJsonForBuild("));
  assert.equal(reverted.direct.length, 1);
  assert.match(reverted.direct[0]!, /ghJsonForBuild\(/);
});

test("W1-T7747: mergeDirectViaRestAsync refuses a sentinel GH_TOKEN like the sync transport", async (t) => {
  const shim = ghShim([], { kind: "t7747-sentinel" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const elsewhere = join(shim.dir, "tmp");
  mkdirSync(elsewhere);
  // A `gh` under the temp dir is a test's own stub, which the transport lets run. Moving the temp dir makes this one
  // stand for the installed CLI.
  setProcessEnv(t, { PATH: `${shim.dir}:${process.env.PATH}`, TMPDIR: elsewhere,
    GH_TOKEN: LIVE_WRITE_SENTINEL_TOKEN, GITHUB_TOKEN: LIVE_WRITE_SENTINEL_TOKEN });
  await assert.rejects(mergeDirectViaRestAsync(PR_URL, undefined, undefined, HEAD, undefined, () => {}), (error: unknown) => {
    assert.ok(error instanceof LiveWriteBlockedError, String(error));
    assert.equal(error.boundary, "gh-transport");
    return true;
  });
  assert.deepEqual(shim.calls(), [], "the sentinel never reaches gh");
});
