/**
 * W1-T9065 — THE FLEET LANE'S `rmd approve` RUNS IN AN ORIGIN/MAIN TREE, AND A REFUSED SELF-SYNC IS A LEDGER ROW.
 *
 * The daemon's checkout is detached and behind origin/main, so every lane approve spawned there died at
 * the CLI's self-sync guard ("refusing to auto-sync ... DETACHED HEAD") with no ledger row, while the lane
 * counted it as filed. The fixtures use a bare origin, a daemon checkout detached at an older sha,
 * and a newer origin/main with a source change and a plan task only main has. The gateway's spawn is
 * recorded, and the REAL `checkCliFreshness` is run in the recorded cwd with the recorded env.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "../src/lib/clock.js";
import { checkCliFreshness, type SelfSyncResult } from "../src/lib/self-sync.js";
import { loadPlan } from "../src/lib/plan.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import { draftFingerprint, fleetLaneStorePath, readFleetLaneStore, refusedHoldMs, triageFleetLane, triageFleetLaneAsync, writeClassificationSnapshot, type DecisionStore, type FleetLaneDeps } from "../src/lib/fleet-lane.js";
import { ratifyCliGateway } from "../src/lib/panel-graph.js";
import { buildFreshTreeReviewRunner, fleetRatifyGateway, freshOriginMainTreeRunner, main, selfSyncRefusalSink, type FreshTreeTools } from "../src/run-task.js";
import { hostWorktreeGit } from "#src/lib/worktree-git.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY, type GitRepo } from "./helpers/git-repo.js";

function scratch(kind: string): string {
  return mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w9065-${kind}-`));
}

function identify(repo: GitRepo): void {
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
}

const PLAN = (ids: string[]) =>
  ids.map((id) => `- id: ${id}\n  title: "task ${id}"\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n`).join("");

/** A material advance keeps the detached daemon checkout on the refusal path.
 *  The same commit files W1-T2 so the child can prove it reads the newer plan. */
function outageFixture(): { daemon: GitRepo; baseSha: string; mainSha: string } {
  const origin = gitRepo({ bare: true, kind: "w9065-origin" });
  const author = gitRepo({ kind: "w9065-author" });
  identify(author);
  mkdirSync(join(author.dir, "bin"));
  mkdirSync(join(author.dir, "plan"));
  writeFileSync(join(author.dir, "bin", "rmd"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(author.dir, "bin", "rmd"), 0o755);
  writeFileSync(join(author.dir, ".gitignore"), "node_modules\n");
  writeFileSync(join(author.dir, "plan", "tasks.yaml"), PLAN(["W1-T1"]));
  author.git("add", "-A");
  author.git("commit", "-q", "-m", "base");
  author.addRemote("origin", origin.dir);
  author.git("push", "-q", "origin", "main");
  const baseSha = author.git("rev-parse", "HEAD");
  const daemon = gitRepo({ cloneFrom: origin.dir, kind: "w9065-daemon" });
  identify(daemon);
  daemon.git("checkout", "-q", "--detach");
  writeFileSync(join(author.dir, "plan", "tasks.yaml"), PLAN(["W1-T1", "W1-T2"]));
  mkdirSync(join(author.dir, "src"));
  writeFileSync(join(author.dir, "src", "lane.ts"), "export const lane = 1;\n");
  author.git("add", "plan/tasks.yaml", "src/lane.ts");
  author.git("commit", "-q", "-m", "main advances plan and source");
  author.git("push", "-q", "origin", "main");
  return { daemon, baseSha, mainSha: author.git("rev-parse", "HEAD") };
}

type Spawned = { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; child: EventEmitter & { pid?: number; unref(): void } };

/** A spawn that records what the gateway would have run, and a child the test exits by hand. */
function recordingSpawn(pid: number | undefined) {
  const calls: Spawned[] = [];
  let notify: (s: Spawned) => void = () => {};
  const spawned = new Promise<Spawned>((resolve) => { notify = resolve; });
  const spawn = ((command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
    const child = Object.assign(new EventEmitter(), { pid, unref: () => {} });
    const call = { command, args, cwd: options.cwd, env: options.env, child };
    calls.push(call);
    notify(call);
    return child;
  }) as never;
  return { calls, spawned, spawn };
}

/** The real freshness check, minus the CI markers a hosted runner sets (they would answer "guarded"). */
function realFreshness(dir: string, env: NodeJS.ProcessEnv): SelfSyncResult {
  const { CI: _ci, GITHUB_ACTIONS: _gha, ...local } = env;
  return checkCliFreshness(dir, local, { warn: () => {}, say: () => {}, reexec: () => assert.fail("must never re-exec") });
}

function withoutGuard(t: TestContext): void {
  const prior = process.env.RMD_SELF_SYNC_DONE;
  delete process.env.RMD_SELF_SYNC_DONE;
  t.after(() => {
    if (prior !== undefined) process.env.RMD_SELF_SYNC_DONE = prior;
  });
}

function readRows(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function laneApproveInFixture(t: TestContext) {
  withoutGuard(t);
  const fx = outageFixture();
  const state = scratch("state");
  const ledgerPath = join(state, "ledger.ndjson");
  const rec = recordingSpawn(4242);
  const gateway = fleetRatifyGateway(fx.daemon.dir, join(state, "logs"), ledgerPath, { worktreeRoot: join(scratch("trees"), "worktrees"), spawn: rec.spawn });
  const done = gateway.approve("P-ready");
  const call = await rec.spawned;
  return { fx, ledgerPath, gateway, done, call };
}

test("W1-T9065: a lane approve from a detached behind checkout runs at origin/main", { timeout: 60_000 }, async (t) => {
  const { fx, ledgerPath, gateway, done, call } = await laneApproveInFixture(t);
  // POSITIVE CONTROL: the daemon's own checkout reproduces the outage — the real check refuses there.
  const inDaemon = realFreshness(fx.daemon.dir, {});
  assert.equal(inDaemon.status, "refused");
  assert.equal(inDaemon.status === "refused" && inDaemon.reason, "off-main");

  assert.deepEqual(call.args, ["approve", "P-ready"]);
  assert.equal(call.env.RMD_SELF_SYNC_DONE, "1");
  assert.notEqual(call.cwd, fx.daemon.dir);
  assert.equal(execFileSync("git", ["-C", call.cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), fx.mainSha, "the child's tree is AT origin/main");
  // The real check, in the recorded cwd with the recorded env, does not refuse...
  assert.notEqual(realFreshness(call.cwd, call.env).status, "refused");
  // ...and the skip is safe, not a bypass: without the guard the same tree is not behind at all.
  const { RMD_SELF_SYNC_DONE: _guard, ...unguarded } = call.env;
  assert.ok(["up-to-date", "worktree"].includes(realFreshness(call.cwd, unguarded).status));
  assert.equal(gateway.inFlight("P-ready"), true, "the hand-off holds its tree while the child runs");

  call.child.emit("exit", 0, null);
  await done;
  assert.equal(gateway.inFlight("P-ready"), false);
  const rows = readRows(ledgerPath).filter((r) => r.task_id === "P-ready");
  assert.deepEqual(rows.map((r) => r.step), ["ratify.cli_started", "ratify.cli_exited"]);
  assert.equal(rows[0]!.pid, 4242);
  assert.equal(rows[1]!.code, 0);
  assert.equal(rows[1]!.sha, fx.mainSha);
});

test("W1-T9065: the approve child reads the origin/main plan", { timeout: 60_000 }, async (t) => {
  const { fx, done, call } = await laneApproveInFixture(t);
  // approveCommand classifies with loadPlan(join(repoRoot, "plan", "tasks.yaml")), repoRoot being the
  // tree its bin/rmd lives in — so the child's plan is the one in the recorded cwd.
  assert.equal(call.command, join(call.cwd, "bin", "rmd"));
  assert.equal(loadPlan(join(fx.daemon.dir, "plan", "tasks.yaml")).byId.has("W1-T2"), false, "control: the stale checkout lacks it");
  assert.equal(loadPlan(join(call.cwd, "plan", "tasks.yaml")).byId.has("W1-T2"), true);
  assert.notEqual(fx.baseSha, fx.mainSha);
  call.child.emit("exit", 1, null);
  await done;
});

class ProcessExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

test("W1-T9065: a refused self-sync writes a self_sync.refused row", async (t) => {
  withoutGuard(t);
  const fx = outageFixture();
  const home = scratch("home");
  const root = join(home, "Remudero-root");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = priorHome; });
  t.mock.method(process, "exit", ((code?: number): never => { throw new ProcessExitCalled(code); }) as typeof process.exit);
  t.mock.method(console, "error", () => {});
  const argv = process.argv;
  process.argv = ["node", "run-task.js", "approve", "P-refused"];
  t.after(() => { process.argv = argv; });

  let caught: unknown;
  await main({ checkFreshness: (_root, env, deps) => checkCliFreshness(fx.daemon.dir, { ...env, CI: "", GITHUB_ACTIONS: "" }, deps) })
    .catch((e) => { caught = e; });
  assert.ok(caught instanceof ProcessExitCalled && caught.code === 1, "the gate still refuses");
  const row = readRows(join(root, "state", "ledger.ndjson")).find((r) => r.step === "self_sync.refused");
  assert.ok(row, "the refusal is a ledger row");
  assert.equal(row.task_id, "P-refused");
  assert.equal(row.verb, "approve");
  assert.equal(row.reason, "off-main");
  assert.equal(row.detached, true);
  assert.equal(row.old_sha, fx.baseSha);
  assert.equal(row.new_sha, fx.mainSha);
});

// ── the lane's hand-off check ───────────────────────────────────────────────────────────────────

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function laneState(ids: string[], store: DecisionStore = {}) {
  const stateDir = scratch("lane");
  const ledgerPath = join(stateDir, "ledger.ndjson");
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: ids.map((id) => ({ id, summary: id, evidenceAnchors: [] })) }));
  writeFileSync(join(stateDir, "inbox-drafts.json"), JSON.stringify(Object.fromEntries(ids.map((id) => [id, { proposalId: id, fragmentYaml: "[]", stampLine: "", anchorFingerprint: "" }]))));
  writeClassificationSnapshot(stateDir, ids.map((proposalId) => ({ proposalId, state: "ready" })));
  writeFileSync(fleetLaneStorePath(stateDir), JSON.stringify(store));
  writeFileSync(ledgerPath, "");
  const approved: string[] = [];
  const write = (step: string, taskId: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(ledgerPath, JSON.stringify({ ts: new Date().toISOString(), run_id: "R", task_id: taskId, step, ...extra }) + "\n", { flag: "a" });
  const deps = (more: Partial<FleetLaneDeps> = {}): FleetLaneDeps => ({
    stateDir, ledgerPath, mergedLastDay: () => 5, approve: (id) => { approved.push(id); }, handoffInFlight: () => false, isPidAlive: () => false, ...more,
  });
  return { stateDir, ledgerPath, approved, write, deps, rows: () => readRows(ledgerPath) };
}

const ID = "adoption:symbol-no-caller:src/lib/ledger.ts:ledgerRowActor";

test("W1-T9065: an approve with no outcome row is recorded and retried", () => {
  const lane = laneState([ID], { [ID]: { decision: "file", ts: new Date(Date.now() - 60_000).toISOString(), handoff: "pending" } });
  lane.write("ratify.cli_started", ID, { verb: "approve", pid: 999_999, sha: SHA_A, log: "approve-x.log" });
  lane.write("ratify.cli_exited", ID, { verb: "approve", code: 1, signal: null, sha: SHA_A, log: "approve-x.log" });

  const first = triageFleetLane(lane.deps({ originMainSha: () => SHA_A }));
  const unrecorded = lane.rows().filter((r) => r.step === "fleet_lane.approve_unrecorded");
  assert.equal(unrecorded.length, 1, "the hand-off that left no outcome is named");
  assert.equal(unrecorded[0]!.code, 1);
  assert.equal(unrecorded[0]!.log, "approve-x.log");
  assert.deepEqual(first.filed, [ID], "and the finding is offered again at once, not a day later");
  assert.deepEqual(lane.approved, [ID]);

  // The retry fails the same way at the same sha: it is recorded, and now waits for main to move.
  lane.write("ratify.cli_exited", ID, { verb: "approve", code: 1, signal: null, sha: SHA_A, log: "approve-y.log" });
  const second = triageFleetLane(lane.deps({ originMainSha: () => SHA_A }));
  assert.equal(lane.rows().filter((r) => r.step === "fleet_lane.approve_unrecorded").at(-1)!.count, 2);
  assert.deepEqual(second.filed, [], "a deterministic failure cannot spin at one sha");
  assert.deepEqual(triageFleetLane(lane.deps({ originMainSha: () => { throw new Error("no git"); } })).filed, [], "an unreadable main is not a moved one");
  assert.deepEqual(triageFleetLane(lane.deps({ originMainSha: () => SHA_B })).filed, [ID], "main moved: retried");
});

test("W1-T9065: a failed hand-off does not spend pace room", () => {
  const gone = "adoption:symbol-no-caller:src/lib/gone.ts:x";
  const lane = laneState([ID], { [gone]: { decision: "file", ts: new Date(Date.now() - 60_000).toISOString(), handoff: "pending" } });
  lane.write("ratify.cli_exited", gone, { verb: "approve", code: 1, signal: null, sha: SHA_A, log: "approve-g.log" });
  const pass = triageFleetLane(lane.deps({ mergedLastDay: () => 1 }));
  assert.deepEqual(pass.filed, [ID], "the one slot the day's pace allows is not spent on a hand-off that never ran");
  assert.equal(pass.room, 0);
  assert.deepEqual(readFleetLaneStore(lane.stateDir)[gone]!.unrecorded, { sha: SHA_A, count: 1 });
});

test("W1-T9065: a hand-off with an outcome row, or one still running, keeps its hold", async () => {
  const ids = ["P-out", "P-running", "P-live-pid", "P-lost", "P-dead-pid"];
  const ts = new Date(Date.now() - 60_000).toISOString();
  const lane = laneState(ids, Object.fromEntries(ids.map((id) => [id, { decision: "file" as const, ts, handoff: "pending" as const, unrecorded: { sha: SHA_A, count: 1 } }])));
  lane.write("ratify.approve_refused", "P-out", { reason: "not ready" });
  lane.write("ratify.cli_started", "P-live-pid", { verb: "approve", pid: 7, sha: SHA_A });
  lane.write("ratify.cli_started", "P-dead-pid", { verb: "approve", pid: 8, sha: SHA_A, log: "approve-d.log" });
  const pass = await triageFleetLaneAsync(lane.deps({
    mergedLastDay: () => 0,
    handoffInFlight: (id) => id === "P-running",
    isPidAlive: (pid) => pid === 7,
  }));
  assert.deepEqual(pass.filed, []);
  const store = readFleetLaneStore(lane.stateDir);
  assert.deepEqual(store["P-out"], { decision: "file", ts, refused: { count: 1 } },
    "an outcome row settles it, clears the failure memory, and a refusal is remembered");
  for (const id of ["P-running", "P-live-pid"]) assert.equal(store[id]!.handoff, "pending", `${id} is still running`);
  assert.deepEqual(lane.rows().filter((r) => r.step === "fleet_lane.approve_unrecorded").map((r) => r.task_id).sort(), ["P-dead-pid", "P-lost"]);
  assert.deepEqual(store["P-dead-pid"]!.unrecorded, { sha: SHA_A, count: 2 });
  assert.deepEqual(store["P-lost"]!.unrecorded, { count: 1 });
});

test("W1-T9065: without a gateway to ask, a hand-off with no rows is left alone", () => {
  const lane = laneState(["P-quiet"], { "P-quiet": { decision: "file", ts: new Date(Date.now() - 60_000).toISOString(), handoff: "pending" } });
  triageFleetLane(lane.deps({ handoffInFlight: undefined }));
  assert.equal(readFleetLaneStore(lane.stateDir)["P-quiet"]!.handoff, "pending");
});

// ── the gateway's failure arms ──────────────────────────────────────────────────────────────────

test("W1-T9065: a hand-off that cannot reach origin/main writes ratify.handoff_failed and spawns nothing", async () => {
  const state = scratch("gw");
  const ledgerPath = join(state, "ledger.ndjson");
  const rec = recordingSpawn(4242);
  const gateway = fleetRatifyGateway(scratch("nowhere"), join(state, "logs"), ledgerPath, {
    spawn: rec.spawn, mainTip: async () => { throw new Error("fatal: unable to access 'https://x-access-token:ghs_secret@github.com/o/r'"); },
  });
  await gateway.reframe("P-r", "cite it");
  assert.equal(rec.calls.length, 0);
  const row = readRows(ledgerPath).find((r) => r.step === "ratify.handoff_failed")!;
  assert.equal(row.verb, "reframe");
  assert.doesNotMatch(String(row.reason), /ghs_secret/, "credentials never reach the ledger");
});

test("W1-T9065: a tree that stops being exact, or a spawn that errors, is a recorded hand-off failure", { timeout: 60_000 }, async () => {
  const state = scratch("gw2");
  const ledgerPath = join(state, "ledger.ndjson");
  const tree = scratch("tree");
  // Each attempt cuts its own tree and removes it when it settles; the seams record both and touch no disk.
  const seams = {
    mainTip: async () => SHA_A, addWorktree: () => {}, removeWorktree: () => {}, prepareWorktree: () => true,
    withWorktreeLease: <T>(_path: string, action: () => Promise<T>) => action(), worktreeRoot: tree, git: () => "",
  };
  const changed = fleetRatifyGateway(tree, join(state, "logs"), ledgerPath, { ...seams, inspectExistingWorktree: () => "unsafe" });
  await changed.approve("P-moved");
  const erroring = recordingSpawn(undefined);
  const failing = fleetRatifyGateway(tree, join(state, "logs"), ledgerPath, { ...seams, inspectExistingWorktree: () => "reusable", spawn: erroring.spawn });
  const done = failing.approve("P-enoent");
  (await erroring.spawned).child.emit("error", new Error("spawn ENOENT"));
  await done;
  const failed = readRows(ledgerPath).filter((r) => r.step === "ratify.handoff_failed");
  assert.deepEqual(failed.map((r) => r.task_id), ["P-moved", "P-enoent"]);
  assert.match(String(failed[0]!.reason), /no longer an exact clean detached checkout/);
  assert.equal(readRows(ledgerPath).some((r) => r.step === "ratify.cli_started"), false, "no pid, no start row");
});

test("W1-T9065: a gateway row the ledger refuses lands on stderr as one JSON line", async (t) => {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => { lines.push(String(chunk)); return true; });
  const gateway = ratifyCliGateway(scratch("r"), scratch("logs"), {
    ledgerPath: "/nonexistent-w9065/ledger.ndjson",
    freshTree: freshOriginMainTreeRunner("/nonexistent", { git: () => "", addWorktree: () => {}, worktreeRoot: "/nonexistent", mainTip: async () => { throw new Error("offline"); } }),
  });
  await gateway.approve("P-stderr");
  t.mock.restoreAll();
  const row = JSON.parse(lines.find((l) => l.includes("ratify.handoff_failed"))!) as Record<string, unknown>;
  assert.equal(row.task_id, "P-stderr");
  assert.match(String(row.ledger_error), /REFUSED|ENOENT|EACCES|EROFS/);
});

test("W1-T9065: the CLI refusal sink falls back to the default root, and to stderr", (t) => {
  const home = scratch("bare-home");
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = priorHome; });
  selfSyncRefusalSink("lint-plan", []).log!("self_sync.refused", { reason: "dirty", count: 2 });
  const row = readRows(join(home, "Remudero", "state", "ledger.ndjson"))[0]!;
  assert.equal(row.task_id, "CLI");
  assert.equal(row.verb, "lint-plan");
  assert.equal("detached" in row, false, "only an off-main refusal knows whether HEAD was detached");

  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => { lines.push(String(chunk)); return true; });
  t.mock.method(console, "error", () => {});
  const sink = selfSyncRefusalSink(undefined, [], () => "/nonexistent-w9065/ledger.ndjson");
  sink.warn!("rmd is behind origin/main but this checkout is on branch `x`, not `main`");
  sink.log!("self_sync.refused", { reason: "off-main" });
  t.mock.restoreAll();
  const fallback = JSON.parse(lines.find((l) => l.includes("self_sync.refused"))!) as Record<string, unknown>;
  assert.equal(fallback.verb, "(none)");
  assert.equal(fallback.detached, false);
});

/**
 * AN APPROVE TREE IS CUT PER ATTEMPT, SO NO OTHER TREE AT THE SAME SHA CAN BLOCK IT (2026-11-18).
 *
 * The daemon and serve are separate clones with their own `.git`, but they share one worktree root.
 * The daemon's refused approve left `approve-<sha12>` behind; serve's `git worktree list` cannot see a
 * tree the daemon's clone registers, so it read the path as absent, ran `git worktree add` there, and
 * every Approve at that sha died on "already exists" until main moved. The fixtures below build that
 * topology for real: one bare origin, two clones of it, and one shared worktree root.
 */

/** One bare origin and two clones of it (the daemon's and serve's), both at the same main sha. */
function daemonAndServeSharingOneRoot(): { daemon: GitRepo; serve: GitRepo; sha: string; root: string } {
  const origin = gitRepo({ bare: true, kind: "approve-tree-origin" });
  const author = gitRepo({ kind: "approve-tree-author" });
  author.addRemote("origin", origin.dir);
  author.git("push", "-q", "origin", "main");
  const daemon = gitRepo({ cloneFrom: origin.dir, kind: "approve-tree-daemon" });
  const serve = gitRepo({ cloneFrom: origin.dir, kind: "approve-tree-serve" });
  const root = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}approve-tree-root-`)), "worktrees");
  mkdirSync(root);
  return { daemon, serve, sha: daemon.git("rev-parse", "HEAD"), root };
}

/** The production seams fleetRatifyGateway wires, minus the node_modules link a fixture has no source for. */
function productionSeams(repo: GitRepo, root: string, sha: string, extra: Partial<FreshTreeTools> = {}) {
  return {
    git: (args: string[]) => hostWorktreeGit(args[1] ?? repo.dir, args.slice(2)),
    addWorktree: (dir: string, path: string, revision: string) => void hostWorktreeGit(dir, ["worktree", "add", "--detach", path, revision]),
    worktreeRoot: root,
    prepareWorktree: () => true,
    mainTip: async () => sha,
    ...extra,
  };
}

const approveTrees = (root: string) => readdirSync(root).filter((name) => name.startsWith("approve-") && !name.endsWith(".lock"));

test("an approve at a sha another clone's leftover tree already names still runs", { timeout: 60_000 }, async () => {
  const { daemon, serve, sha, root } = daemonAndServeSharingOneRoot();
  // The daemon's approve is refused by its child, the 03:54Z adoption approve's shape.
  const refused = await freshOriginMainTreeRunner(daemon.dir, productionSeams(daemon, root, sha))(async () => {
    throw new Error("ratify.approve_refused: duplicate");
  }).then(() => "resolved", (error: Error) => error.message);
  assert.match(refused, /approve_refused/);
  // A leftover the daemon's clone registers, at the sha-keyed name the old code derived.
  daemon.git("worktree", "add", "--detach", join(root, `approve-${sha.slice(0, 12)}`), sha);

  let ranIn: string | undefined;
  const outcome = await freshOriginMainTreeRunner(serve.dir, productionSeams(serve, root, sha))(async (tree) => {
    ranIn = tree.path;
    assert.equal(hostWorktreeGit(tree.path, ["rev-parse", "HEAD"]).trim(), sha);
    return "queued";
  });
  assert.equal(outcome, "queued");
  assert.ok(ranIn, "serve's approve must reach its child");
  assert.notEqual(basename(ranIn), `approve-${sha.slice(0, 12)}`);
  // Each attempt removed its own tree; only the deliberate leftover stays.
  assert.deepEqual(approveTrees(root), [`approve-${sha.slice(0, 12)}`]);
});

test("two concurrent approves at one sha each run in their own tree", { timeout: 60_000 }, async () => {
  const { daemon, sha, root } = daemonAndServeSharingOneRoot();
  const runner = freshOriginMainTreeRunner(daemon.dir, productionSeams(daemon, root, sha));
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const seen: string[] = [];
  const attempt = () => runner(async (tree) => {
    seen.push(tree.path);
    if (seen.length === 2) release();
    await barrier; // both attempts hold their trees at once
    return tree.path;
  });
  const [a, b] = await Promise.all([attempt(), attempt()]);
  assert.notEqual(a, b);
  assert.deepEqual(approveTrees(root), []);
});

test("an attempt's failed tree removal never replaces the attempt's outcome", { timeout: 60_000 }, async () => {
  const { daemon, sha, root } = daemonAndServeSharingOneRoot();
  const removed: string[] = [];
  const runner = freshOriginMainTreeRunner(daemon.dir, productionSeams(daemon, root, sha, {
    removeWorktree: (_dir, path) => { removed.push(path); throw new Error("worktree remove: busy"); },
  }));
  const path = await runner(async (tree) => tree.path);
  assert.deepEqual(removed, [path]);
  assert.ok(existsSync(path), "a tree whose removal failed is left for the worktree reaper");
});

test("an approve whose add fails removes nothing it did not make", { timeout: 60_000 }, async () => {
  const { daemon, sha, root } = daemonAndServeSharingOneRoot();
  const removed: string[] = [];
  const runner = freshOriginMainTreeRunner(daemon.dir, productionSeams(daemon, root, sha, {
    addWorktree: () => { throw new Error("fatal: add refused"); },
    removeWorktree: (_dir, path) => void removed.push(path),
  }));
  await assert.rejects(runner(async () => assert.fail("no tree, no child")), /add refused/);
  assert.deepEqual(removed, []);
});

test("a reviewer tree's stable path held by a directory its clone does not register is cut beside it", { timeout: 60_000 }, async () => {
  const { daemon, serve, sha, root } = daemonAndServeSharingOneRoot();
  const stable = join(root, `reviewer-${sha.slice(0, 12)}`);
  daemon.git("worktree", "add", "--detach", stable, sha); // registered by the OTHER clone
  const spawnedIn: string[] = [];
  const failures: string[] = [];
  const review = buildFreshTreeReviewRunner(serve.dir, {
    ...productionSeams(serve, root, sha),
    git: (args) => hostWorktreeGit(args[1] ?? serve.dir, args.slice(2)),
    withWorktreeLease: async (_tree, action) => action(),
    spawnReview: async (worktree) => { spawnedIn.push(worktree); return 0; },
  });
  const code = await review("1", [], { originMainSha: sha }, (failure) => failures.push(failure));
  assert.deepEqual(failures, []);
  assert.equal(code, 0);
  assert.equal(spawnedIn.length, 1);
  assert.notEqual(spawnedIn[0], stable);
  assert.equal(hostWorktreeGit(spawnedIn[0]!, ["rev-parse", "HEAD"]).trim(), sha);
});

// ── 2026-11-29: a refused finding waits longer before the lane files the same draft again ─────────

test("2026-11-29: a finding the approve step refused waits a day, then two, and a changed draft waits only the day", () => {
  const MIN = 60_000, DAY = 24 * 60 * MIN;
  const t0 = Date.now() - 20 * DAY;
  const lane = laneState([ID]);
  const at = (ms: number) => lane.deps({ clock: fixedClock(t0 + ms) });
  const row = (ms: number, step: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(lane.ledgerPath, JSON.stringify({ ts: new Date(t0 + ms).toISOString(), run_id: "R", task_id: ID, step, ...extra }) + "\n", { flag: "a" });
  const store = () => readFleetLaneStore(lane.stateDir)[ID]!;

  assert.deepEqual(triageFleetLane(at(0)).filed, [ID], "positive control: a ready draft is filed");
  const filedDraft = store().draft;
  assert.ok(filedDraft, "the decision records which draft it handed over");
  row(MIN, "ratify.approve_refused", { reason: "a duplicate of an existing task" });
  assert.deepEqual(triageFleetLane(at(2 * MIN)).filed, []);
  assert.deepEqual(store().refused, { count: 1, draft: filedDraft }, "the refusal is remembered with its draft");

  assert.deepEqual(triageFleetLane(at(DAY + MIN)).filed, [ID], "one refusal waits the ordinary day");
  assert.equal(lane.rows().filter(r => r.step === "fleet_lane.decided").at(-1)!.refused_before, 1);
  row(DAY + 2 * MIN, "approve.error", { error: "plan-PR preflight refused the approve push" });
  assert.deepEqual(triageFleetLane(at(DAY + 3 * MIN)).filed, []);
  const held = triageFleetLane(at(2 * DAY + 3 * MIN));
  assert.deepEqual(held.filed, [], "the second refusal of the same draft waits two days, not one");
  assert.equal(held.heldRefused, 1);
  assert.deepEqual(store().refused, { count: 2, draft: filedDraft });
  assert.deepEqual(triageFleetLane(at(3 * DAY + 2 * MIN)).filed, [ID], "and is filed again once they pass");

  row(3 * DAY + 3 * MIN, "ratify.approve_refused", { reason: "a duplicate of an existing task" });
  assert.deepEqual(triageFleetLane(at(3 * DAY + 4 * MIN)).filed, []);
  assert.equal(store().refused!.count, 3, "the third refusal would wait four days");
  writeFileSync(join(lane.stateDir, "inbox-drafts.json"), JSON.stringify({ [ID]: { proposalId: ID, fragmentYaml: "- id: NEW-1", stampLine: "", anchorFingerprint: "" } }));
  assert.deepEqual(triageFleetLane(at(4 * DAY + 3 * MIN)).filed, [ID], "a changed draft waits only the ordinary day");
  row(4 * DAY + 4 * MIN, "ratify.approved");
  triageFleetLane(at(4 * DAY + 5 * MIN));
  assert.equal(store().refused, undefined, "an approval clears the refusal memory");
  assert.deepEqual([refusedHoldMs(1), refusedHoldMs(3), refusedHoldMs(9)], [DAY, 4 * DAY, 16 * DAY], "the wait doubles to at most 16 days");
});

test("2026-11-29: a retry that leaves no outcome keeps the refusal, and a changed draft's refusals count from one", () => {
  const MIN = 60_000, DAY = 24 * 60 * MIN;
  const t0 = Date.now() - 20 * DAY;
  const lane = laneState([ID]);
  const at = (ms: number) => lane.deps({ clock: fixedClock(t0 + ms) });
  const row = (ms: number, step: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(lane.ledgerPath, JSON.stringify({ ts: new Date(t0 + ms).toISOString(), run_id: "R", task_id: ID, step, ...extra }) + "\n", { flag: "a" });
  const store = () => readFleetLaneStore(lane.stateDir)[ID]!;

  assert.deepEqual(triageFleetLane(at(0)).filed, [ID]);
  const filedDraft = store().draft;
  row(MIN, "ratify.approve_refused", { reason: "a duplicate of an existing task" });
  triageFleetLane(at(2 * MIN));
  assert.deepEqual(triageFleetLane(at(DAY + MIN)).filed, [ID], "the retry after the day");
  row(DAY + 2 * MIN, "ratify.cli_exited", { verb: "approve", code: 1, signal: null, sha: SHA_A, log: "approve-x.log" });
  assert.deepEqual(triageFleetLane(at(DAY + 3 * MIN)).filed, [ID], "a retry that left no outcome is offered again at once");
  assert.deepEqual(store().refused, { count: 1, draft: filedDraft }, "and keeps the refusal it has not yet answered");
  row(DAY + 4 * MIN, "ratify.approve_refused", { reason: "a duplicate of an existing task" });
  triageFleetLane(at(DAY + 5 * MIN));
  assert.deepEqual(store().refused, { count: 2, draft: filedDraft }, "so the next refusal of that draft is its second");
  assert.deepEqual(triageFleetLane(at(2 * DAY + 4 * MIN)).filed, [], "and waits two days");

  writeFileSync(join(lane.stateDir, "inbox-drafts.json"), JSON.stringify({ [ID]: { proposalId: ID, fragmentYaml: "- id: NEW-1", stampLine: "", anchorFingerprint: "" } }));
  assert.deepEqual(triageFleetLane(at(2 * DAY + 5 * MIN)).filed, [ID], "a changed draft waits only the ordinary day");
  row(2 * DAY + 6 * MIN, "ratify.approve_refused", { reason: "a duplicate of an existing task" });
  triageFleetLane(at(2 * DAY + 7 * MIN));
  assert.equal(store().refused!.count, 1, "the changed draft's first refusal is counted as its first");
  assert.notEqual(store().refused!.draft, filedDraft);
});

test("2026-11-29: a finding never refused is filed before a refused one whose wait has passed", () => {
  const refused = "adoption:symbol-no-caller:src/lib/a.ts:x";
  const fresh = "adoption:symbol-no-caller:src/lib/b.ts:y";
  const lane = laneState([refused, fresh]);
  const draft = draftFingerprint(JSON.parse(readFileSync(join(lane.stateDir, "inbox-drafts.json"), "utf8"))[refused]);
  writeFileSync(fleetLaneStorePath(lane.stateDir), JSON.stringify({
    [refused]: { decision: "file", ts: new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString(), draft, refused: { count: 1, draft } },
  }));
  assert.deepEqual(triageFleetLane(lane.deps({ mergedLastDay: () => 1 })).filed, [fresh],
    "the one slot goes to the first filing, though the refused finding comes first in the registry");
  lane.write("ratify.approved", fresh);
  assert.deepEqual(triageFleetLane(lane.deps({ mergedLastDay: () => 2 })).filed, [refused], "the retry takes the next slot");
});
