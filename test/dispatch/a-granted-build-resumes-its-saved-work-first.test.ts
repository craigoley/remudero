/**
 * W1-T19216: a finished build that needs a file outside its task's list saves its work, asks for the file and stops. On
 * 2026-12-26 seven such requests had been granted within a minute, and none of those builds had started again 5 to 24 hours
 * later. The three earlier restarts had all thrown the saved work away, because main already held the file that was asked for.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { readBuildScopeRecovery, restoreBuildScopeRecovery, saveBuildScopeRecovery } from "#src/lib/proof-amendment.js";
import type { RunResult } from "#src/lib/run-result.js";
import type { IndependentBlockRelease } from "#src/lib/status.js";
import { hostWorktreeGit } from "#src/lib/worktree-git.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T990726";
const DECLARED = "src/declared.ts";
const ASKED = "src/asked.ts";
const CREATED = "src/created.ts";
const lines = (name: string, change: Record<number, string> = {}) =>
  Array.from({ length: 30 }, (_, i) => `${change[i] ?? `export const ${name}${i} = ${i};`}\n`).join("");

/** A build committed DECLARED and left out the files in `leftOut`; its work is saved, and main then moves on by `main`. */
async function savedBuild(t: TestContext, leftOut: Record<string, string>, main: Record<string, string>) {
  const repo = gitRepo({ kind: "granted-build" });
  t.after(repo.cleanup);
  const write = (files: Record<string, string>) => {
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
  commit({ [DECLARED]: lines("declared"), [ASKED]: lines("asked") }, "base");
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
  const text = (file: string) => readFileSync(join(repo.dir, file), "utf8");
  return { restore: () => restoreBuildScopeRecovery(read.data, repo.dir, git), text, status: () => git(["status", "--porcelain"]) };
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
  await assert.rejects(clash.restore(), /apply/);
  assert.equal(clash.text(ASKED), overlap[ASKED], "the file main holds is neither edited nor deleted");
  assert.equal(clash.status(), "");

  const gained = await savedBuild(t, { [CREATED]: "export const created = 1;\n" }, { [CREATED]: "export const fromMain = 1;\n" });
  await assert.rejects(gained.restore(), /recovery companion already exists: src\/created\.ts/);
  assert.equal(gained.text(CREATED), "export const fromMain = 1;\n");
  assert.equal(gained.status(), "");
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
