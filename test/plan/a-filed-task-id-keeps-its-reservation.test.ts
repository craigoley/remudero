// W1-T17987: on 2026-12-22 the reservation of W1-T17977 was deleted six minutes after its record had merged. A refused
// garden filing had given its id back and still remembered it; an approval then reserved the free number; the garden's
// retry filed its record under it; and the approval failed and released "its" ref. Each test runs real git against a
// bare public repository, which holds refs/rmd-id, and a bare plan destination, which holds the records.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { stagedTaskFileIds } from "#src/lib/feedback-landing.js";
import { failedGitAnswer, filedTaskId, filedTaskIdAsync, filedTaskIds, hostFiledIdSources, hostFiledIdSourcesAsync } from "#src/lib/filed-task-ids.js";
import { GardenMintBudget } from "#src/lib/gardener.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import {
  releaseTaskIdReservation, releaseTaskIdReservationAsync, RESERVATION_RELEASED_STEP, RESERVATION_RELEASE_SKIPPED_STEP,
  RESERVATION_RELEASING_STEP, RESERVATION_RETAKE_STEP, retakeTaskIdReservation, retakeTaskIdReservationAsync,
} from "#src/lib/task-id-release.js";
import { gitRemoteRefReserver, gitRemoteRefReserverAsync, taskIdReservationRef } from "#src/lib/task-id-reservation.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ciLearningTaskIdMinter, hostWorktreeGitResult } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown> & { step: string };
const LANDING = "rmd-task-files-landing";
const shard = (id: string) => `- id: ${id}\n  repo: remudero\n  status: queued\n`;
const pathOf = (id: string) => `plan/tasks.d/${id}-fixture.yaml`;

/** A public repository and a plan destination, each a bare origin and a clone, and the host file that names the destination. */
function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17987-`));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const seed = { "plan/tasks.yaml": "[]\n" };
  const pub = originWithClone(join(root, "public"), { seed: { ...seed, [pathOf("W1-T90001")]: shard("W1-T90001") } });
  const ops = originWithClone(join(root, "repos", "remudero-ops"), { seed: { ...seed, [pathOf("W1-T90000")]: shard("W1-T90000") } });
  for (const { clone } of [pub, ops]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  t.after(() => {
    for (const { origin } of [pub, ops]) origin.cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
  const rows: Row[] = [];
  const log = (step: string, fields: Record<string, unknown>) => void rows.push({ ...fields, step });
  const run = (args: string[]) => {
    const r = spawnSync("git", ["-C", pub.clone.dir, ...args], { encoding: "utf8" });
    return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const host = { stateDir: () => stateDir as string | undefined, publicRun: run, waiting: () => stagedTaskFileIds(root) };
  return {
    root, stateDir, pub, ops, rows, log, run, host,
    /** What the landing queue, the reap and each lane ask, sync and awaited. */
    filed: (id: string) => filedTaskId(id, hostFiledIdSources(host, hostWorktreeGitResult)),
    filedAsync: (id: string) => filedTaskIdAsync(id, hostFiledIdSourcesAsync(host)),
    refSha: (id: string) => pub.origin.git("for-each-ref", "--format=%(objectname)", taskIdReservationRef(id)),
    /** Another writer's own claim: a create-if-absent push, as every lane makes it. */
    reserve: (id: string, branch: string) => {
      const reserver = gitRemoteRefReserver({ run, filingBranch: branch });
      assert.equal(reserver.attempt(id, reserver.mintAnchor()), "created", `positive control: ${id} was free`);
      return { taskId: id, sha: reserver.wonAnchor!(id)! };
    },
    /** Files `id` on a branch of `repo`, as a pull request's head or as main. */
    file: (repo: { clone: GitRepo }, id: string, branch: string) => {
      const { clone } = repo;
      clone.git("checkout", "-q", "-B", "filing", "origin/main");
      mkdirSync(join(clone.dir, "plan/tasks.d"), { recursive: true });
      writeFileSync(join(clone.dir, pathOf(id)), shard(id));
      clone.git("add", "plan");
      clone.git("commit", "-q", "-m", `file ${id}`);
      clone.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    },
    steps: (step: string) => rows.filter((r) => r.step === step),
  };
}
type World = ReturnType<typeof world>;

/** Puts one file in the landing queue, as a landing behind an open pull request leaves it. */
function queueFile(w: World, id: string): void {
  const abs = join(w.stateDir, "task-files-landing-pending", pathOf(id));
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, shard(id));
  writeFileSync(`${abs}.meta.json`, JSON.stringify({ baseBlob: null, claim: "filed", proof: "grep: id" }));
}

test("a release keeps the reservation of an id that a task file on the plan destination names, and says where", async (t) => {
  const w = world(t);
  const cases: Array<[string, RegExp, (id: string) => void]> = [
    ["W1-T91001", /main branch of the plan destination/, (id) => w.file(w.ops, id, "main")],
    ["W1-T91002", /live branch of the plan destination/, (id) => w.file(w.ops, id, "open-pull-request")],
    ["W1-T91003", /main branch of the public repository/, (id) => w.file(w.pub, id, "main")],
    ["W1-T91004", /waits for the landing/, (id) => queueFile(w, id)],
  ];
  for (const [id, where, file] of cases) {
    const held = w.reserve(id, "approve-1");
    file(id);
    const opts = { reason: "failed before its branch was pushed", lane: "approve", log: w.log };
    w.ops.clone.git("update-ref", "-d", "refs/remotes/origin/open-pull-request");
    const before = w.ops.clone.git("for-each-ref");
    assert.equal(releaseTaskIdReservation(w.run, held, { ...opts, filed: w.filed }), "kept_filed", id);
    assert.equal(await releaseTaskIdReservationAsync(async (args) => w.run(args), held, { ...opts, filed: w.filedAsync }), "kept_filed", id);
    assert.equal(w.refSha(id), held.sha, `${id} keeps its ref`);
    assert.equal(w.ops.clone.git("for-each-ref"), before, "the read writes no ref");
    const [row] = w.steps(RESERVATION_RELEASE_SKIPPED_STEP).filter((r) => r.reserved_id === id);
    assert.match(String(row?.detail), where);
    assert.doesNotMatch(JSON.stringify(row), /remudero-ops|open-pull-request/, "a row names no private repository or branch");
  }
  assert.deepEqual(w.steps(RESERVATION_RELEASING_STEP), [], "no delete was attempted");

  // An id whose digits another record's id starts with is not that id, and an unfiled one is released.
  const free = w.reserve("W1-T9100", "approve-1");
  assert.equal(releaseTaskIdReservation(w.run, free, { reason: "refused", lane: "approve", log: w.log, filed: w.filed }), "released");
  assert.equal(w.refSha("W1-T9100"), "");
});

test("an id stays reserved when a place that may hold its file does not answer", async (t) => {
  const w = world(t);
  const held = w.reserve("W1-T91011", "approve-1");
  const opts = { reason: "refused", lane: "approve", log: w.log };
  const keeps = async (why: RegExp) => {
    w.rows.length = 0;
    assert.equal(releaseTaskIdReservation(w.run, held, { ...opts, filed: w.filed }), "unreadable");
    assert.equal(await releaseTaskIdReservationAsync(async (args) => w.run(args), held, { ...opts, filed: w.filedAsync }), "unreadable");
    assert.equal(w.refSha(held.taskId), held.sha);
    for (const row of w.rows) assert.match(String(row.detail), why);
  };
  const url = w.ops.clone.git("remote", "get-url", "origin");
  w.ops.clone.git("remote", "set-url", "origin", join(w.root, "gone.git"));
  await keeps(/cannot tell whether the id is filed: the plan destination: git ls-remote exited/);
  w.ops.clone.git("remote", "set-url", "origin", url);
  // Branches and no main: the listing did not answer for the records that have merged.
  w.ops.origin.git("branch", "-m", "main", "trunk");
  await keeps(/no main/);
  w.ops.origin.git("branch", "-m", "trunk", "main");
  writeFileSync(planDestinationPath(w.stateDir), "{");
  await keeps(/host file/);
  assert.throws(() => filedTaskIds(["W1-T1 or anything"], { places: () => [] }), /not a task id/);
  const malformed = { name: "the plan destination" as const, branches: "all" as const, run: () => ({ status: 0, stdout: "garbage\n", stderr: "" }) };
  assert.match(JSON.stringify(filedTaskId("W1-T91011", { places: () => [malformed] })), /malformed/);
  assert.deepEqual(failedGitAnswer(new Error("spawn EAGAIN")), { status: 1, stdout: "", stderr: "spawn EAGAIN" });
});

test("W1-T20373: a branch's files that main holds are read once, on main, and every filed id is still found", (t) => {
  const w = world(t);
  const { clone } = w.ops;
  const commit = (branch: string, files: Record<string, string>) => {
    clone.git("checkout", "-q", "-B", "filing", "origin/main");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(clone.dir, path, ".."), { recursive: true });
      writeFileSync(join(clone.dir, path), text);
    }
    clone.git("add", ".");
    clone.git("commit", "-q", "-m", branch);
    clone.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  };
  // The text of W1-T91063 is on main too, but outside its plan folder, so on main it is no task file.
  commit("main", { [pathOf("W1-T91060")]: shard("W1-T91060"), "docs/example.yaml": shard("W1-T91063") });
  clone.git("fetch", "-q", "origin");
  for (const n of [1, 2, 3]) commit(`pull-request-${n}`, { [pathOf("W1-T91061")]: shard("W1-T91061"), [`plan/note-${n}.md`]: `note ${n}\n` });
  commit("moves-it-into-the-plan", { [pathOf("W1-T91063")]: shard("W1-T91063") });
  const asked: string[][] = [];
  const run = (args: string[]) => {
    asked.push(args);
    return hostWorktreeGitResult(clone.dir, args) as { status: number; stdout: string; stderr: string };
  };
  const places = () => [{ name: "the plan destination" as const, run, branches: "all" as const }];
  const main = "a task file on the main branch of the plan destination", live = "a task file on a live branch of the plan destination";
  const found = filedTaskIds(["W1-T90000", "W1-T91060", "W1-T91061", "W1-T91062", "W1-T91063"], { places });
  assert.deepEqual([...found].sort(), [["W1-T90000", main], ["W1-T91060", main], ["W1-T91061", live], ["W1-T91063", live]]);
  const objects = asked.filter(([verb]) => verb === "grep").flatMap((args) => args.filter((arg) => /^[0-9a-f]{40}$/.test(arg)));
  const blob = (ref: string) => clone.git("rev-parse", ref);
  assert.deepEqual(objects.sort(), [
    clone.git("ls-remote", "origin", "refs/heads/main").split("\t")[0]!, blob(`filing:${pathOf("W1-T91063")}`),
    ...[1, 2, 3].map((n) => blob(`origin/pull-request-${n}:plan/note-${n}.md`)), blob(`origin/pull-request-1:${pathOf("W1-T91061")}`),
  ].sort(), "main once, and each file that differs from it once, however many branches hold it");
  asked.length = 0;
  assert.deepEqual(filedTaskId("W1-T91060", { places }), { filed: true, where: main });
  assert.equal(asked.filter(([verb]) => verb === "grep").length, 1, "an id that main files needs no look at the branches");
  assert.deepEqual(filedTaskId("W1-T91062", { places }), { filed: false });
});

test("W1-T20373: a search that was cut off, or that lists fewer files than there are, never says that an id is free", (t) => {
  const w = world(t);
  w.file(w.ops, "W1-T91071", "open-pull-request");
  w.file(w.ops, "W1-T91073", "another-pull-request");
  const real = (args: string[]) => hostWorktreeGitResult(w.ops.clone.dir, args) as { status: number; stdout: string; stderr: string };
  const verdict = (id: string, run: typeof real) => filedTaskId(id, { places: () => [{ name: "the plan destination", run, branches: "all" }] });
  assert.deepEqual(verdict("W1-T91072", real), { filed: false }, "positive control: the whole search says free");
  const killed = { status: 1, stdout: "", stderr: "" }; // what the callers' adapters make of a git that a signal ended
  const greps = (stand: (nth: number, args: string[]) => ReturnType<typeof real> | undefined) => {
    let nth = 0;
    return (args: string[]) => (args[0] === "grep" ? stand(++nth, args) ?? real(args) : real(args));
  };
  const cases: Array<[string, typeof real]> = [
    ["every search is cut off", greps(() => killed)],
    ["only the branches' search is cut off", greps((nth) => (nth >= 3 ? killed : undefined))],
    ["it is cut off after some hits", greps((nth) => (nth === 1 ? { ...killed, stdout: "part of a hit" } : undefined))],
    ["the second search lists one file less", greps((nth, args) => (args.includes("-L") ? { ...real(args), stdout: real(args).stdout.split("\n").slice(1).join("\n") } : undefined))],
    ["the files of the branches cannot be listed", (args) => (args[0] === "rev-list" ? { status: 128, stdout: "", stderr: "bad tree" } : real(args))],
    ["the list of files is malformed", (args) => (args[0] === "rev-list" ? { status: 0, stdout: "garbage\n", stderr: "" } : real(args))],
  ];
  for (const [why, run] of cases) assert.equal(verdict("W1-T91072", run).filed, "unreadable", why);
  assert.equal(verdict("W1-T91071", cases[1]![1]).filed, "unreadable", "a filed id is not free either when its branch was not read");
});

test("with no plan destination every live branch of the public repository counts, and an empty repository holds no file", (t) => {
  const w = world(t);
  const sources = hostFiledIdSources({ stateDir: () => undefined, publicRun: w.run }, hostWorktreeGitResult);
  w.file(w.pub, "W1-T91021", "open-pull-request");
  assert.deepEqual([...filedTaskIds(["W1-T91021", "W1-T90001", "W1-T91022"], sources).keys()].sort(), ["W1-T90001", "W1-T91021"]);
  assert.equal(filedTaskIds([], sources).size, 0);
  const empty = { name: "the public repository" as const, branches: "all" as const, run: () => ({ status: 0, stdout: "", stderr: "" }) };
  assert.deepEqual(filedTaskId("W1-T91021", { places: () => [empty] }), { filed: false });
});

test("every deletion of a reservation is recorded before it is pushed, and one that cannot be recorded does not happen", async (t) => {
  const w = world(t);
  const held = w.reserve("W1-T91031", "approve-1");
  const opts = { reason: "the join push was rejected", lane: "approve", filed: w.filed };
  const dies = (args: string[]) => {
    if (args[0] === "push") throw new Error("the process ended in the push");
    return w.run(args);
  };
  assert.equal(releaseTaskIdReservation(dies, held, { ...opts, log: w.log }), "failed");
  assert.deepEqual(w.rows[0], { step: RESERVATION_RELEASING_STEP, reserved_id: held.taskId, ref: taskIdReservationRef(held.taskId), sha: held.sha, lane: "approve", reason: "the join push was rejected" });
  const deaf = (step: string, fields: Record<string, unknown>) => {
    if (step === RESERVATION_RELEASING_STEP) throw new Error("the ledger is full");
    w.log(step, fields);
  };
  assert.equal(releaseTaskIdReservation(w.run, held, { ...opts, log: deaf }), "failed");
  assert.equal(w.refSha(held.taskId), held.sha, "an unrecorded delete is not pushed");
  const minted = ciLearningTaskIdMinter(w.pub.clone.dir, undefined, undefined, { destinationSnapshot: null, destinationStateDir: () => w.stateDir });
  const id = minted(LANDING);
  assert.throws(() => minted.release!(id, "refused"), /without a ledger/);
  assert.notEqual(w.refSha(id), "", "a minter with no ledger deletes nothing");
});

test("a retry whose id another writer now holds files under a new id, and the other writer's failure deletes nothing", async (t) => {
  for (const awaited of [false, true]) {
    const w = world(t);
    // The minter bounds each later git call by three times this mint's own duration, under two seconds here, and a call
    // cut off there keeps the id by design. A loaded runner must not decide which of the two this test sees.
    const budget = new GardenMintBudget(() => 600_000);
    budget.observe = () => {};
    const mint = ciLearningTaskIdMinter(w.pub.clone.dir, w.log, undefined, { budget, destinationSnapshot: null, destinationStateDir: () => w.stateDir });
    const retake = async (kept: { taskId: string; sha?: string }) => (awaited ? mint.retakeAsync!(kept, LANDING) : mint.retake!(kept, LANDING));
    const id = mint(LANDING);
    const kept = { taskId: id, sha: mint.heldSha(id) };
    assert.equal(await retake(kept), true, "an id the minter still holds is used again");

    // The landing refused the file and gave the id back; nobody took it, so the retry reserves it again.
    if (awaited) await mint.releaseAsync!(id, "refused"); else mint.release!(id, "refused");
    assert.equal(w.refSha(id), "");
    assert.equal(await retake(kept), true, JSON.stringify(w.rows));
    const again = mint.heldSha(id)!;
    assert.equal(w.refSha(id), again, "the retry holds a real reservation, not a memory of one");

    // Given back again, and this time an approval reserves the free number first.
    if (awaited) await mint.releaseAsync!(id, "refused"); else mint.release!(id, "refused");
    const approval = w.reserve(id, "approve-1");
    assert.equal(await retake({ taskId: id, sha: again }), false, "the number is the approval's now");
    assert.equal(w.refSha(id), approval.sha);
    assert.notEqual(mint(LANDING), id);

    // A record filed under a number whose ref is gone (the state of W1-T17977) is not free either.
    w.file(w.ops, "W1-T91041", "main");
    assert.equal(await retake({ taskId: "W1-T91041" }), false);
    assert.equal(w.refSha("W1-T91041"), "");

    // Nor is one whose ref this lane still holds: the release kept the ref because the record had merged.
    const merged = w.reserve("W1-T91042", LANDING);
    w.file(w.ops, merged.taskId, "main");
    assert.equal(await retake(merged), false);
    assert.equal(w.refSha(merged.taskId), merged.sha);
    assert.deepEqual(w.steps(RESERVATION_RETAKE_STEP).map((r) => [r.reserved_id, r.outcome]),
      [[id, "held"], [id, "retaken"], [id, "taken"], ["W1-T91041", "filed"], ["W1-T91042", "filed"]]);
    assert.equal(w.steps(RESERVATION_RELEASED_STEP).length, 2);
  }
});

test("a retry whose reads or push fail does not reuse the id", async () => {
  const absent = { status: 0, stdout: "", stderr: "" };
  const kept = { taskId: "W1-T91051", sha: "a".repeat(40) };
  const rows: unknown[] = [];
  const log = (_step: string, fields: Record<string, unknown>) => void rows.push(fields.outcome);
  const reserver = (attempt: () => "taken" | "unreachable") => ({ mintAnchor: () => "b".repeat(40), attempt });
  const free = () => ({ filed: false }) as const;
  const base = { run: () => absent, filed: free, lane: "garden", log, reserver: reserver(() => "taken") };
  assert.equal(retakeTaskIdReservation(kept, { ...base, run: () => ({ status: 128, stdout: "", stderr: "" }) }), undefined);
  assert.equal(retakeTaskIdReservation(kept, { ...base, filed: () => ({ filed: "unreadable", reason: "no answer" }) }), undefined);
  assert.equal(retakeTaskIdReservation(kept, base), undefined, "lost the push to another writer");
  assert.equal(retakeTaskIdReservation(kept, { ...base, reserver: reserver(() => "unreachable") }), undefined);
  assert.equal(retakeTaskIdReservation(kept, { ...base, run: () => { throw new Error("spawn EAGAIN"); } }), undefined);
  assert.equal(await retakeTaskIdReservationAsync(kept, {
    lane: "garden", log, filed: async () => free(), run: async () => { throw new Error("spawn EAGAIN"); }, reserver: gitRemoteRefReserverAsync({ run: async () => absent }),
  }), undefined);
  assert.deepEqual(rows, ["unreadable", "unreadable", "taken", "unreadable", "unreadable", "unreadable"]);
});
