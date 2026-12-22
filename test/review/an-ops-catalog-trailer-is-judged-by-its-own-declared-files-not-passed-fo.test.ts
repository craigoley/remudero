import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";

type Scope = { outcome: "found"; files: readonly string[] | undefined }
  | { outcome: "absent" | "unreadable" | "ops-unreadable" };
type Input = {
  trailerCommits?: { sha: string; subject: string; taskId: string }[];
  changedPaths?: readonly string[];
  taskFilesForId?: (taskId: string) => readonly string[] | undefined;
  opsScopeForId?: (taskId: string) => Scope;
};
type Verdict = { ok: boolean; defect?: string; message: string };
type OpsReader = (taskId: string, mergeBase: string, root: string) => Scope | Promise<Scope>;

// @ts-expect-error The gate script is outside the TypeScript project.
const { evaluateCommitTrailerGate, followupCommitImplementationTrailerRefusal, main } = await import("#scripts/acceptance-author-gate.mjs") as {
  evaluateCommitTrailerGate: (input: Input) => Verdict;
  followupCommitImplementationTrailerRefusal: (input: Input) => Verdict | undefined;
  main: (args: string[], options: { root: string; readOpsScope: OpsReader }) => void | Promise<void>;
};

const taskId = "W1-T900437";
const trailer = { sha: "d".repeat(40), subject: "chore: add credit", taskId };
const input: Input = {
  trailerCommits: [trailer],
  changedPaths: ["plan/tasks.yaml"],
  taskFilesForId: () => undefined,
};
const passMessage = "no follow-up commit trailer credits an implementation absent from this pull request";
const note = `${taskId} scope unenforced: ops record unreadable`;
const refusal = {
  ok: false,
  defect: "follow-up-implementation-trailer",
  message: `Commit ${trailer.sha} (${trailer.subject}) carries Remudero-Task: ${taskId}, but this pull request `
    + "changes only plan-scope path(s) and does not ship its non-plan file(s): src/feature.ts. "
    + "Remove the trailer from that commit or include the implementation changes.",
};

test("an ops-catalog trailer declaring a non-plan file refuses a plan-only branch", () => {
  const opsScopeForId = (id: string): Scope => {
    assert.equal(id, taskId);
    return { outcome: "found", files: ["plan/tasks.yaml", "src/feature.ts"] };
  };
  assert.deepEqual(evaluateCommitTrailerGate({ ...input, opsScopeForId }), refusal);
  assert.deepEqual(followupCommitImplementationTrailerRefusal({ ...input, opsScopeForId }), refusal);
});

test("an unreadable ops record names the unenforced scope in the pass message", () => {
  assert.deepEqual(evaluateCommitTrailerGate({ ...input, opsScopeForId: () => ({ outcome: "unreadable" }) }), {
    ok: true, message: `${passMessage}. ${note}`,
  });
});

test("a public-plan trailer keeps its follow-up-implementation-trailer defect and message", async t => {
  let opsReads = 0;
  const opsScopeForId = (): Scope => { opsReads++; return { outcome: "unreadable" }; };
  assert.deepEqual(evaluateCommitTrailerGate({ ...input, taskFilesForId: () => ["src/feature.ts"], opsScopeForId }), refusal);
  for (const files of [[], ["plan/tasks.yaml"]]) {
    assert.deepEqual(evaluateCommitTrailerGate({ ...input, taskFilesForId: () => files, opsScopeForId }), {
      ok: true, message: passMessage,
    });
  }
  assert.equal(opsReads, 0, "the public declaration answers before ops, even when it declares no non-plan files");
  const result = await check(t, fixture(t, true), () => { assert.fail("a public commit trailer must not read ops"); });
  assert.equal(result.code, 1);
  assert.match(result.messages.join("\n"), /REFUSED \(follow-up-implementation-trailer\).*src\/feature.ts/);
});

test("an unreadable ops scope is never a silent pass", () => {
  for (const opsScopeForId of [
    (): Scope => ({ outcome: "unreadable" }),
    (): Scope => ({ outcome: "ops-unreadable" }),
    (): Scope => { throw new Error("private catalog failure"); },
  ]) {
    const result = evaluateCommitTrailerGate({ ...input, opsScopeForId });
    assert.equal(result.ok, true);
    assert.equal(result.message, `${passMessage}. ${note}`);
  }
});

test("absent, omitted and plan-scoped ops declarations retain the trailer pass", () => {
  for (const scope of [{ outcome: "absent" }, { outcome: "found", files: undefined },
    { outcome: "found", files: [] }, { outcome: "found", files: ["plan/tasks.yaml"] }] as Scope[]) {
    assert.deepEqual(evaluateCommitTrailerGate({ ...input, opsScopeForId: () => scope }), { ok: true, message: passMessage });
  }
  assert.deepEqual(evaluateCommitTrailerGate(input), { ok: true, message: passMessage });
  assert.deepEqual(evaluateCommitTrailerGate({ ...input, taskFilesForId: undefined,
    opsScopeForId: () => ({ outcome: "found", files: ["src/feature.ts"] }) }), refusal);
});

test("ops trailer lookups stay scoped to a readable plan-only diff and a public miss", () => {
  const opsScopeForId = (): Scope => { assert.fail("ops must not be consulted"); };
  for (const changedPaths of [undefined, [], ["src/feature.ts"]]) {
    assert.deepEqual(evaluateCommitTrailerGate({ ...input, changedPaths, opsScopeForId }), { ok: true, message: passMessage });
  }
  assert.deepEqual(evaluateCommitTrailerGate({ ...input, trailerCommits: undefined, opsScopeForId }), { ok: true, message: passMessage });
  assert.deepEqual(evaluateCommitTrailerGate({ ...input, taskFilesForId: () => { throw new Error("public plan unreadable"); },
    opsScopeForId }), { ok: true, message: passMessage });
});

test("unreadable commit scopes are named individually without hiding a later refusal", () => {
  const other = "W1-T900438";
  const trailerCommits = [trailer, trailer, { ...trailer, taskId: other }];
  const result = evaluateCommitTrailerGate({ ...input, trailerCommits, opsScopeForId: () => ({ outcome: "ops-unreadable" }) });
  assert.equal(result.message, `${passMessage}. ${note}. ${other} scope unenforced: ops record unreadable`);
  assert.equal(evaluateCommitTrailerGate({ ...input, trailerCommits, opsScopeForId: id => id === taskId
    ? { outcome: "unreadable" } : { outcome: "found", files: ["src/feature.ts"] } }).defect, refusal.defect);
});

function fixture(t: TestContext, publicRecord = false) {
  const repo = gitRepo({ scope: t });
  mkdirSync(join(repo.dir, "plan"));
  writeFileSync(join(repo.dir, "plan/tasks.yaml"), publicRecord ? `- id: ${taskId}
  title: Public implementation fixture
  repo: remudero
  type: implement
  status: queued
  verify: auto
  risk: low
  depends_on: []
  files: [src/feature.ts]
` : "[]\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "base plan");
  const ancestor = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "plan/filing.yaml"), "[]\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", `chore: filing\n\nRemudero-Task: ${taskId}`);
  const event = join(repo.dir, ".git/event.json");
  writeFileSync(event, JSON.stringify({ pull_request: {
    body: "## Acceptance\n\n- claim: filing\n  proof: unit test: fixture filing\n",
    base: { sha: ancestor },
    head: { sha: repo.git("rev-parse", "HEAD"), ref: "topic" },
  } }));
  return { root: repo.dir, ancestor, event };
}

async function check(t: TestContext, f: ReturnType<typeof fixture>, readOpsScope: OpsReader) {
  const messages: string[] = [];
  const log = t.mock.method(console, "log", (message: string) => { messages.push(message); });
  const error = t.mock.method(console, "error", (message: string) => { messages.push(message); });
  const priorExit = process.exitCode;
  try {
    await main(["--event-path", f.event, "--commit-trailer-only"], { root: f.root, readOpsScope });
    return { code: process.exitCode, messages };
  } finally {
    log.mock.restore();
    error.mock.restore();
    process.exitCode = priorExit;
  }
}

test("the CI caller supplies a commit-only task's merge-base ops scope to the trailer gate", async t => {
  const f = fixture(t);
  const reads: string[][] = [];
  const result = await check(t, f, async (id, ancestor, root) => {
    reads.push([id, ancestor, root]);
    return { outcome: "found", files: ["src/feature.ts"] };
  });
  assert.deepEqual(reads, [[taskId, f.ancestor, f.root]]);
  assert.equal(result.code, 1);
  assert.match(result.messages.join("\n"), /REFUSED \(follow-up-implementation-trailer\).*src\/feature.ts/);
});

test("the CI caller reports both rejected and unreadable commit-only ops reads", async t => {
  const f = fixture(t);
  for (const reader of [
    async (): Promise<Scope> => ({ outcome: "unreadable" }),
    async (): Promise<Scope> => { throw new Error("private ops failure"); },
  ]) {
    const result = await check(t, f, reader);
    assert.equal(result.code, 0);
    assert.deepEqual(result.messages, [`acceptance-author-gate: OK — ${passMessage}. ${note}`]);
  }
});

test("the CI caller names an ops scope when its merge-base git read fails", async t => {
  const f = fixture(t);
  const realExec = childProcess.execFileSync;
  const exec = t.mock.method(childProcess, "execFileSync", (...args: unknown[]) => {
    if (args[0] === "git" && Array.isArray(args[1]) && args[1][0] === "merge-base") {
      throw new Error("merge-base git read unavailable");
    }
    return Reflect.apply(realExec, childProcess, args);
  });
  syncBuiltinESMExports();
  try {
    const result = await check(t, f, () => { assert.fail("an unverifiable merge base cannot select an ops snapshot"); });
    assert.equal(result.code, 0);
    assert.deepEqual(result.messages, [`acceptance-author-gate: OK — ${passMessage}. ${note}`]);
  } finally {
    exec.mock.restore();
    syncBuiltinESMExports();
  }
});
