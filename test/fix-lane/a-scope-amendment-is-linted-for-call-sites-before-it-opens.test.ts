import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { findTaskShard, newAmendedBlockers, requestOpsScopeAmendment, requestScopeAmendmentAtMain, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import { designContractChanged, lintTask, promoteIntroducedPlanOnlyDiagnostics } from "#src/lib/task-linter.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const taskId = "W1-T13952";
const modulePath = "src/lib/scoped-module.ts";
const callerPath = "src/lib/scoped-caller.ts";
const shardPath = `plan/tasks.d/${taskId}-fixture.yaml`;
const callProof = `grep: runScoped( in ${callerPath}`;
const shard = `- id: ${taskId}
  title: A fix updates the scoped caller
  repo: remudero
  type: implement
  verify: auto
  origin: fix-lane fixture
  risk: high
  design: "NO-INVARIANTS: The task already specifies the behavior."
  files: [${callerPath}]
  acceptance:
    - claim: the existing caller is exercised
      proof: 'unit test: the existing caller is exercised'
`;

function fixture(t: TestContext, callerEdit: string, state: { state: string; merged?: boolean } | Error = { state: "open" }) {
  const repo = gitRepo({ scope: t, kind: "scope-call-site" });
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), content);
  };
  put(shardPath, shard);
  put(callerPath, "export const baseline = 1;\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "base containing the task and caller");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.addRemote("origin", "https://github.com/example/remudero.git");
  put(modulePath, "export async function runScoped() { return 1; }\n");
  if (callerEdit) put(callerPath, `export const baseline = 1;\n${callerEdit}\n`);
  repo.git("add", ".");
  repo.git("commit", "-qm", "target PR implementation");

  const request = {
    taskId, prNumber: 42, prUrl: "https://github.com/example/remudero/pull/42",
    headSha: repo.git("rev-parse", "HEAD"), trailerTaskId: taskId,
    paths: [modulePath], changedPaths: [modulePath],
  };
  const calls = { writes: [] as string[], pushed: 0, opened: [] as string[], reads: [] as string[][] };
  const ports: ProofAmendmentWritePorts = {
    repoDir: repo.dir,
    findShard: (dir, id) => dir === repo.dir ? { path: shardPath, text: shard } : findTaskShard(dir, id),
    worktreeAdd: (_dir, path, branch) => { repo.addWorktree(path, branch, base); },
    worktreeRemove: (_dir, path) => { repo.git("worktree", "remove", "--force", path); },
    worktreePathFor: () => join(repo.dir, "amendment"),
    writeFile: (path, content) => { calls.writes.push(content); writeFileSync(path, content); },
    gitAdd: () => {},
    gitCommit: () => "amendment-head",
    gitPush: () => { calls.pushed++; },
    probeExisting: () => undefined,
    createPr: ({ body }) => {
      calls.opened.push(body);
      return { prNumber: 43, prUrl: "https://github.com/example/remudero/pull/43" };
    },
    lookupIdentity: () => undefined,
    recordIdentity: () => {},
    updateBranch: () => ({ ok: true }),
    readTargetPr: (args) => {
      calls.reads.push(args);
      if (state instanceof Error) throw state;
      return state;
    },
  };
  const run = (input = request, writer = ports) =>
    requestScopeAmendmentAtMain(input, writer, async () => ({ path: shardPath, text: shard }));
  return { repo, request, calls, ports, base, put, run };
}

const scopedImport = `./${basename(modulePath, ".ts")}.js`;
const addedCall = `import { runScoped } from ${JSON.stringify(scopedImport)};\nvoid runScoped();`;

test("W1-T13952 criterion 1: a new module without an added caller is blocked by the hosted call-site rule", async (t) => {
  const f = fixture(t, "// runScoped() is wired up later\nfunction runScoped() {}");
  const result = await f.run();
  assert.equal(result.kind, "refused", JSON.stringify(result));
  assert.match(result.detail, /call-site: .*new module .*introduced by this plan-only shard/);
  assert.deepEqual([f.calls.writes.length, f.calls.pushed, f.calls.opened.length], [0, 0, 0]);
});

test("W1-T13952 criterion 2: an added invocation produces one grep criterion naming the caller", async (t) => {
  const f = fixture(t, addedCall);
  assert.equal((await f.run()).kind, "created");
  const task = parseTasksFromYaml(f.calls.writes[0]!, shardPath)[0]!;
  assert.deepEqual(task.files, [callerPath, modulePath]);
  assert.deepEqual(task.acceptance?.map(({ proof }) => proof), ["unit test: the existing caller is exercised", callProof]);
  assert.match(f.calls.opened[0]!, /Add call-site criteria from the target PR diff/);
  assert.equal(f.repo.git("grep", "-n", "-e", "runScoped(", f.request.headSha, "--", callerPath).endsWith("void runScoped();"), true);
  assert.throws(() => f.repo.git("grep", "-q", "-e", "runScoped(", f.base, "--", callerPath), { status: 1 });
});

test("W1-T13952 criterion 3: merged, closed and unreadable targets cannot open a scope amendment", async (t) => {
  for (const state of [{ state: "closed", merged: true }, { state: "closed" }, new Error("REST unavailable")]) {
    const f = fixture(t, addedCall, state);
    assert.deepEqual(await f.run(), state instanceof Error
      ? { kind: "refused", reason: "target-pr-unreadable", detail: "Error: REST unavailable" }
      : { kind: "refused", reason: "target-pr-not-open", detail: `#42 is ${state.merged ? "merged" : "closed"}` });
    assert.deepEqual(f.calls.reads, [["api", "repos/example/remudero/pulls/42"]]);
    assert.deepEqual([f.calls.pushed, f.calls.opened.length], [0, 0]);
  }
  const state = { state: "open" };
  const f = fixture(t, addedCall, state);
  const result = await f.run(f.request, { ...f.ports, gitPush: () => { state.state = "closed"; } });
  assert.deepEqual(result, { kind: "refused", reason: "target-pr-not-open", detail: "#42 is closed" });
  assert.equal(f.calls.reads.length, 2);
  assert.deepEqual(f.calls.opened, []);
});

test("W1-T13952 criterion 4: the written shard passes hosted plan-only diagnostics against the base tree", async (t) => {
  const f = fixture(t, addedCall);
  assert.equal((await f.run()).kind, "created");
  const baseTask = parseTasksFromYaml(shard, shardPath)[0]!;
  const task = parseTasksFromYaml(f.calls.writes[0]!, shardPath)[0]!;
  const baseFiles = new Set(f.repo.git("ls-tree", "-r", "--name-only", f.base).split("\n"));
  const moduleExists = (path: string) => baseFiles.has(path);
  const diagnostics = lintTask(task, {
    moduleExists, planOnlyFiling: true, baseAcceptance: baseTask.acceptance,
    readGrepProofFile: (path) => moduleExists(path) ? f.repo.git("show", `${f.base}:${path}`) : undefined,
    requireDesignInvariantDeclaration: designContractChanged(baseTask, task),
  }).violations;
  const baseDiagnostics = lintTask(baseTask, { moduleExists }).violations;
  assert.deepEqual(promoteIntroducedPlanOnlyDiagnostics(diagnostics, baseDiagnostics, false).filter((v) => v.severity === "block"), []);
  const withoutCallSite = f.calls.writes[0]!.split("\n").filter((line) => !line.includes("calls runScoped") && !line.includes(callProof)).join("\n");
  const blocked = newAmendedBlockers(shard, withoutCallSite, shardPath, taskId, undefined, { moduleExists });
  assert.deepEqual(blocked?.blockers.map((v) => v.check), ["call-site"]);
  assert.equal(readFileSync(join(f.repo.dir, shardPath), "utf8"), shard);
});

test("one module's call-site proof cannot clear a second module with no caller", async (t) => {
  const f = fixture(t, addedCall);
  const uncalled = "src/lib/scoped-unused.ts";
  f.put(modulePath, "function runScoped() { return 1; }\nexport { runScoped };\n");
  f.put(uncalled, "export function unused() { return 2; }\n");
  f.repo.git("add", modulePath, uncalled);
  f.repo.git("commit", "-qm", "add an uncalled module to the target diff");
  const paths = [modulePath, uncalled];
  const result = await f.run({
    ...f.request, headSha: f.repo.git("rev-parse", "HEAD"), paths, changedPaths: paths,
  });
  assert.deepEqual(result, {
    kind: "refused", reason: "amended-shard-lint", detail: `call-site: no caller in the target PR diff for ${uncalled}`,
  });
  assert.deepEqual(f.calls.opened, []);
});

test("the ops writer uses the implementation repository's base and target PR state before landing", async (t) => {
  const f = fixture(t, addedCall);
  const opsDir = join(f.repo.dir, "ops");
  f.repo.addWorktree(opsDir, "ops-fixture", f.base);
  f.repo.addWorktree(join(f.repo.dir, "remudero"), "code-fixture", f.base);
  const records: string[] = [];
  let state = "closed";
  const request = () => requestOpsScopeAmendment(f.request, shardPath, {
    destination: () => ({ outcome: "named", owner: "example", repo: "ops", checkoutDir: opsDir, kinds: [] }),
    readRecord: async () => ({ path: shardPath, text: shard, pin: f.base }),
    lookupIdentity: f.ports.lookupIdentity,
    recordIdentity: f.ports.recordIdentity,
    readTargetPr: (args) => {
      assert.deepEqual(args, ["api", "repos/example/remudero/pulls/42"]);
      return { state };
    },
    land: async (_destination, input) => {
      records.push(input.content);
      return { landed: [input.relPath], prUrl: "https://github.com/example/ops/pull/43",
        waiting: [], refused: [], setAside: [], pushed: true };
    },
  });
  assert.deepEqual(await request(), { kind: "refused", reason: "target-pr-not-open", detail: "#42 is closed" });
  assert.deepEqual(records, []);
  state = "open";
  assert.equal((await request()).kind, "created");
  assert.equal(parseTasksFromYaml(records[0]!, shardPath)[0]?.acceptance?.at(-1)?.proof, callProof);
});
