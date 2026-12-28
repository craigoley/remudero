/**
 * W1-T19216: a finished build that needs a file outside its task's list saves its work, asks for the file and stops. On
 * 2026-12-26 seven such requests had been granted within a minute, and none of those builds had started again 5 to 24 hours
 * later. The three earlier restarts had all thrown the saved work away, because main already held the file that was asked for.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { readBuildScopeRecovery, restoreBuildScopeRecovery, saveBuildScopeRecovery, scopeRecoveryNotes } from "#src/lib/proof-amendment.js";
import type { RunResult } from "#src/lib/run-result.js";
import type { IndependentBlockRelease } from "#src/lib/status.js";
import { hostWorktreeGit } from "#src/lib/worktree-git.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T990726";
const DECLARED = "src/declared.ts";
const ASKED = "src/asked.ts";
const CREATED = "src/created.ts";
const ALSO = "src/also.ts";
const lines = (name: string, change: Record<number, string> = {}) =>
  Array.from({ length: 30 }, (_, i) => `${change[i] ?? `export const ${name}${i} = ${i};`}\n`).join("");

/** A build committed DECLARED and left out the files in `leftOut`; its work is saved, and main then moves on by `main`. */
async function savedBuild(t: TestContext, leftOut: Record<string, string | Buffer>, main: Record<string, string>) {
  const repo = gitRepo({ kind: "granted-build" });
  t.after(repo.cleanup);
  const write = (files: Record<string, string | Buffer>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
  };
  const commit = (files: Record<string, string>, message: string) => {
    write(files);
    repo.git("add", "--", ...Object.keys(files));
    repo.git("commit", "-qm", message);
  };
  const git = (args: string[]) => hostWorktreeGit(repo.dir, args);
  commit({ [DECLARED]: lines("declared"), [ASKED]: lines("asked"), [ALSO]: lines("also") }, "base");
  const base = git(["rev-parse", "HEAD"]).trim();
  git(["update-ref", "refs/remotes/origin/main", base]);
  commit({ [DECLARED]: lines("declared", { 2: "export const built = true;" }) }, "the build");
  write(leftOut);
  const path = await saveBuildScopeRecovery({ root: join(repo.dir, ".git", "fixture"), taskId: TASK, branch: `run-${TASK}-1`, amendmentUrl: "",
    worktreePath: repo.dir, headSha: git(["rev-parse", "HEAD"]).trim(), companions: Object.keys(leftOut), git });
  git(["reset", "-q", "--hard", base]);
  git(["clean", "-qfd"]);
  commit(main, "main moves on");
  const read = readBuildScopeRecovery(path, TASK);
  if (read.status !== "verified") assert.fail(read.reason);
  const bytes = (file: string) => readFileSync(join(repo.dir, file));
  return { restore: () => restoreBuildScopeRecovery(read.data, repo.dir, git), bytes, text: (file: string) => bytes(file).toString("utf8"), status: () => git(["status", "--porcelain"]) };
}

test("W1-T19216 criterion 1: a granted build goes on with its saved work when main already holds the file it asked for", async (t) => {
  const f = await savedBuild(t, { [ASKED]: lines("asked", { 3: "export const edited = true;" }), [CREATED]: "export const created = 1;\n" },
    { [ASKED]: lines("asked", { 25: "export const fromMain = true;" }) });
  await f.restore();
  assert.equal(f.text(DECLARED), lines("declared", { 2: "export const built = true;" }));
  assert.equal(f.text(ASKED), lines("asked", { 3: "export const edited = true;", 25: "export const fromMain = true;" }), "main's later change stays");
  assert.equal(f.text(CREATED), "export const created = 1;\n");
  assert.deepEqual(f.status().trimEnd().split("\n").sort(), [` M ${ASKED}`, ` M ${DECLARED}`, `?? ${CREATED}`], "uncommitted edits and nothing else");
});

test("W1-T19216 criterion 2: saved work that main has overtaken is refused and leaves main's files as they are", async (t) => {
  const overlap = { [ASKED]: lines("asked", { 3: "export const fromMain = true;" }) };
  const clash = await savedBuild(t, { [ASKED]: lines("asked", { 3: "export const edited = true;" }), [CREATED]: "export const created = 1;\n" }, overlap);
  assert.deepEqual((await clash.restore()).map(({ path }) => path), [ASKED], "the overtaken edit is named, not made");
  assert.equal(clash.text(ASKED), overlap[ASKED], "the file main holds is neither edited nor deleted");
  assert.equal(clash.text(DECLARED), lines("declared", { 2: "export const built = true;" }), "a file main left alone keeps its saved edit");
  assert.deepEqual(clash.status().trimEnd().split("\n").sort(), [` M ${DECLARED}`, `?? ${CREATED}`], "nothing else is left over");

  const gained = await savedBuild(t, { [CREATED]: "export const created = 1;\n" }, { [CREATED]: "export const fromMain = 1;\n" });
  await assert.rejects(gained.restore(), /recovery companion already exists: src\/created\.ts/);
  assert.equal(gained.text(CREATED), "export const fromMain = 1;\n");
  assert.equal(gained.status(), "");
});

/** A build that changed, renamed and deleted files, saved and then restored onto a main that moved on by `move`. */
async function restoreOnto(t: TestContext, build: (dir: string) => void, move: (dir: string) => void) {
  const repo = gitRepo({ kind: "saved-build-clash" });
  t.after(repo.cleanup);
  const git = (args: string[]) => hostWorktreeGit(repo.dir, args);
  const commitAll = (message: string) => { repo.git("add", "-A"); repo.git("commit", "-qm", message); };
  mkdirSync(join(repo.dir, "src"));
  for (const name of ["kept", "edited", "moved", "dropped"]) writeFileSync(join(repo.dir, `src/${name}.ts`), lines(name));
  commitAll("base");
  const base = git(["rev-parse", "HEAD"]).trim();
  git(["update-ref", "refs/remotes/origin/main", base]);
  build(repo.dir);
  commitAll("the build");
  mkdirSync(join(repo.dir, dirname(CREATED)), { recursive: true });
  writeFileSync(join(repo.dir, CREATED), "export const created = 1;\n");
  const path = await saveBuildScopeRecovery({ root: join(repo.dir, ".git", "fixture"), taskId: TASK, branch: `run-${TASK}-1`, amendmentUrl: "",
    worktreePath: repo.dir, headSha: git(["rev-parse", "HEAD"]).trim(), companions: [CREATED], git });
  git(["reset", "-q", "--hard", base]);
  git(["clean", "-qfd"]);
  move(repo.dir);
  commitAll("main moves on");
  const read = readBuildScopeRecovery(path, TASK);
  if (read.status !== "verified") assert.fail(read.reason);
  return { restore: () => restoreBuildScopeRecovery(read.data, repo.dir, git), dir: repo.dir, status: () => git(["status", "--porcelain"]),
    text: (file: string) => readFileSync(join(repo.dir, file), "utf8") };
}

const edit = (name: string, change: Record<number, string>) => (dir: string) => writeFileSync(join(dir, `src/${name}.ts`), lines(name, change));

test("a saved build loses only the files that clash with main, whatever the clash is", async (t) => {
  const f = await restoreOnto(t, (dir) => {
    edit("kept", { 2: "export const built = true;" })(dir);
    edit("edited", { 3: "export const built = true;" })(dir);
    renameSync(join(dir, "src/moved.ts"), join(dir, "src/renamed.ts"));
    writeFileSync(join(dir, "src/renamed.ts"), lines("moved", { 4: "export const built = true;" }));
    edit("dropped", { 5: "export const built = true;" })(dir);
  }, (dir) => {
    edit("edited", { 3: "export const fromMain = true;" })(dir);
    edit("moved", { 4: "export const fromMain = true;" })(dir);
    rmSync(join(dir, "src/dropped.ts"));
  });
  const clashes = await f.restore();
  assert.deepEqual(clashes.map(({ path }) => path).sort(), ["src/dropped.ts", "src/edited.ts", "src/renamed.ts"]);
  for (const { path, diff } of clashes) {
    assert.ok(diff.startsWith("diff --git ") && diff.includes(`b/${path}`) && diff.includes("+export const built = true;"), path);
    assert.equal(diff.match(/^diff --git /gm)?.length, 1, "one file's edit and no other's");
  }
  assert.equal(f.text("src/kept.ts"), lines("kept", { 2: "export const built = true;" }));
  assert.equal(f.text("src/edited.ts"), lines("edited", { 3: "export const fromMain = true;" }));
  assert.equal(f.text("src/moved.ts"), lines("moved", { 4: "export const fromMain = true;" }));
  assert.deepEqual(f.status().trimEnd().split("\n").sort(), [" M src/kept.ts", `?? ${CREATED}`], "main's files are untouched and nothing is left over");
});

test("a clash in the only edited file still keeps the file the build created, and shows the edit", async (t) => {
  const f = await restoreOnto(t, edit("edited", { 3: "export const built = true;" }), edit("edited", { 3: "export const fromMain = true;" }));
  const clashes = await f.restore();
  assert.deepEqual(clashes.map(({ path }) => path), ["src/edited.ts"]);
  assert.match(clashes[0]!.diff, /^\+export const built = true;$/m);
  assert.equal(f.status().trimEnd(), `?? ${CREATED}`);
});

test("a file in another encoding comes back byte for byte when another file clashes", async (t) => {
  // The changed line holds a Latin-1 letter, then a carriage return and text that reads like a patch header.
  const latin1 = Buffer.from(lines("asked", { 2: "// caf\u00e9\rdiff --git a/x b/x" }), "latin1");
  const f = await savedBuild(t, { [ASKED]: latin1, [ALSO]: lines("also", { 3: "export const edited = true;" }) },
    { [ALSO]: lines("also", { 3: "export const fromMain = true;" }) });
  assert.deepEqual((await f.restore()).map(({ path }) => path), [ALSO]);
  assert.deepEqual(f.bytes(ASKED), latin1);
});

test("an asked-for file that the build left unchanged does not cost the saved work", async (t) => {
  const f = await savedBuild(t, { [ASKED]: lines("asked") }, { "src/other.ts": "export {};\n" });
  assert.deepEqual(await f.restore(), []);
  assert.equal(f.status().trimEnd(), ` M ${DECLARED}`);
});

test("the next worker is given each clashing edit, and a long one is named instead of shown", () => {
  assert.equal(scopeRecoveryNotes([], [], "unused"), "");
  const notes = scopeRecoveryNotes([{ path: "src/a.ts", diff: "diff a\n" }, { path: "src/big.ts", diff: "x".repeat(30_000) }, { path: "src/c.ts", diff: "diff c\n" }], [], "");
  assert.match(notes, /src\/a\.ts:\ndiff a\n/);
  assert.match(notes, /src\/big\.ts: its earlier edit is too long to show here/);
  assert.match(notes, /src\/c\.ts:\ndiff c\n/);
  assert.ok(notes.length < 2_000);
});

/** The daemon's starts over A..E on two lanes, with `released` as the evidence that ended one task's block. */
async function starts(released: Record<string, IndependentBlockRelease["evidence"]>): Promise<string[]> {
  const ids = ["A", "B", "C", "D", "E"];
  const plan = loadPlanFromYaml(JSON.stringify(ids.map((id) => ({ id, title: id, repo: "remudero", type: "implement", verify: "auto",
    origin: "architect", status: "queued", files: [`src/${id}.ts`], acceptance: [{ claim: id, proof: `unit test: ${id}` }] }))), "granted fixture");
  const started: string[] = [];
  const finish = new Map<string, (result: RunResult) => void>();
  const wakes: Array<() => void> = [];
  let stopping = false;
  const run = runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkFreshness: () => ({ stale: false }),
    independentBlockReleases: () => new Map(Object.entries(released).map(([taskId, evidence]) => [taskId, {
      blockingRunId: `${taskId}-1`, blockedAt: "2026-12-26T12:00:00.000Z", latchCount: 1, backoffMs: 0, receiptRecorded: true, evidence }])),
    checkStop: () => (stopping ? "test done" : undefined),
    log: () => {},
    runOne: (id: string) => { started.push(id); return new Promise<RunResult>((resolve) => finish.set(id, resolve)); },
    sleep: () => new Promise<void>((resolve) => { wakes.push(resolve); }),
  } as unknown as DaemonDeps, { laneCount: 2, max: ids.length });
  const settle = (id: string) => finish.get(id)?.({ taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 });
  for (let i = 0; i < 40 && started.length < 2; i++) await flush();
  const first = started[1]!;
  settle(first);
  for (let i = 0; i < 40 && started.length < 3; i++) await flush();
  stopping = true;
  for (let i = 0; i < 40; i++) {
    for (const id of started) settle(id);
    for (const wake of wakes.splice(0)) wake();
    await flush();
  }
  await run;
  return started.slice(0, 3);
}

test("W1-T19216 criterion 3: a granted build starts ahead of new work and every other released task keeps its place", async () => {
  assert.deepEqual(await starts({}), ["A", "B", "C"], "control: plan order");
  assert.deepEqual(await starts({ E: "scope_granted" }), ["E", "A", "B"]);
  assert.deepEqual(await starts({ C: "scope_granted", D: "proof_corrected", E: "scope_granted" }), ["C", "D", "E"], "a lane that frees up takes one too");
  for (const evidence of ["main_moved", "contract_revised", "provider_recovered", "waited_alone"] as const) {
    assert.deepEqual(await starts({ E: evidence }), ["A", "B", "C"], evidence);
  }
});
