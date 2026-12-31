// W1-T18788: the harness commits only a task's declared files. What else the worker changed stayed in the worktree, and
// every check before the pull request read it there, so a proof could pass on a file the pull request did not hold.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { leftOutFilesAProofNeeds, leftOutLedgerFields, withoutLeftOutFiles, type LeftOutFiles } from "#src/lib/left-out-files.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { defaultProofRunnerAsync, failingWithoutLeftOutFiles } from "#src/lib/pr-open.js";
import { renderPreopenGatePrompt, withFiledProofCheck, type PreopenGateResult } from "#src/lib/preopen-gate.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runTask } from "#test/helpers/run-task-test.js";

const TASK_ID = "W1-T991878";
const DECLARED = "src/lib/reader.ts";
const LEFT_OUT = "contracts/targets.json";
const ABSENT = "(no such file)";
const PROOF = `grep: NEW_TARGET in ${LEFT_OUT}`;

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function worker(text: string): WorkerResult {
  return { sessionId: "fixture", costUsd: 0.01, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

/** One build whose worker writes its declared file and one data file the task does not declare. */
async function build(t: TestContext, opts: { proof?: string; isNew?: boolean } = {}) {
  const proof = opts.proof ?? PROOF;
  const root = ownedFixtureDir(t, "rmd-w18788-").dir;
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, [`- id: ${TASK_ID}`, "  title: read the new target", "  repo: remudero", "  type: implement", "  verify: auto",
    "  risk: high", `  files: [${DECLARED}]`, "  origin: test", "  status: queued", "  acceptance:",
    "    - claim: the new target is listed", `      proof: ${JSON.stringify(proof)}`, ""].join("\n"));
  const origin = gitRepo({ bare: true, kind: "pushed-tree-origin", scope: t });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "pushed-tree-seed", scope: t });
  const hooks = join(root, "no-hooks");
  mkdirSync(hooks);
  seed.git("config", "core.hooksPath", hooks);
  put(seed.dir, "plan/tasks.yaml", readFileSync(planPath, "utf8"));
  if (opts.isNew !== true) put(seed.dir, LEFT_OUT, "[]\n");
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  const repoDir = join(root, "repos", "remudero");
  seed.git("clone", "-q", origin.dir, repoDir);
  for (const [key, value] of [["core.hooksPath", hooks], ["user.email", "fixture@remudero.invalid"], ["user.name", "fixture"]]) {
    seed.git("-C", repoDir, "config", key!, value!);
  }

  const seen: { at: string; text: string }[] = [];
  const read = (at: string, cwd: string) => {
    const text = existsSync(join(cwd, LEFT_OUT)) ? readFileSync(join(cwd, LEFT_OUT), "utf8") : ABSENT;
    seen.push({ at, text });
    return text;
  };
  const prompts: string[] = [];
  let calls = 0;
  let worktree = "";
  const spawn = async (args: { cwd: string; prompt: string }) => {
    calls += 1;
    if (calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    worktree = args.cwd;
    prompts.push(args.prompt);
    if (prompts.length === 1) {
      put(args.cwd, DECLARED, "export const target = \"NEW_TARGET\";\n");
      put(args.cwd, LEFT_OUT, "[\"NEW_TARGET\"]\n");
    } else {
      read("repair", args.cwd);
    }
    return worker("REPORT\nCOMMIT_MESSAGE: feat(lib): read the new target\n");
  };
  const created: string[][] = [];
  let afterOpen: string | undefined;
  const result = await withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true, owner: "acme", planPath,
    config: { claudeBin: "/bin/true", root, installRoot: process.cwd(), workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    spawn: spawn as typeof spawnWorker,
    implementPush: async (cwd: string) => { read("push", cwd); },
    containmentExec: async (token: string) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    otherOpenPrReader: async () => [],
    preopenGate: async (cwd: string) => { read("gate", cwd); return { kind: "pass", durationMs: 1 }; },
    prOpenProofRunner: async (asked: string, _base: string | undefined, cwd: string) => {
      read("proof", cwd);
      const [, pattern, path] = /^grep: (\S+) in (\S+)$/.exec(asked)!;
      // What the real `rmd check-proof` answers for a file that is not there; the test below runs it.
      if (!existsSync(join(cwd, path!))) return { status: 4, stdout: "verdict:    exec_error" };
      return readFileSync(join(cwd, path!), "utf8").includes(pattern!) ? { status: 0, stdout: "verdict:    pass" }
        : { status: 1, stdout: "verdict:    no-match" };
    },
    prOpenRefusalIssues: { create: () => "", list: () => [] },
    implementScopeAmendment: () => ({ kind: "refused", reason: "fixture", detail: "the record is not amended here" }),
    prCreateExec: (_command: string, args: string[]) => { created.push(args); afterOpen = readFileSync(join(worktree, LEFT_OUT), "utf8"); return ""; },
  } as unknown as Parameters<typeof runTask>[1]));
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { result, rows, seen, prompts, created, afterOpen };
}

test("W1-T18788: a proof that passes only beside a file the commit left out does not open a pull request", async (t) => {
  for (const isNew of [false, true]) {
    const { result, rows, seen, prompts, created } = await build(t, { isNew });
    assert.equal(created.length, 0, "the pull request would hold no file that proves its claim");
    assert.equal(result.verdict, "failed");
    assert.equal(rows.find((row) => row.step === "implement.harness_commit")?.undeclared?.toString(), LEFT_OUT, "control: the commit left it out");
    for (const { at, text } of seen.filter((one) => one.at === "gate" || one.at === "push")) assert.equal(text, isNew ? ABSENT : "[]\n", `${at} read the pushed tree`);
    assert.equal(seen.find((one) => one.at === "repair")?.text, "[\"NEW_TARGET\"]\n", "the worker's own file is back when it is asked to repair");
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /your commit does NOT hold them/);
    assert.ok(prompts[1]!.includes(`  - "${LEFT_OUT}"`), "the worker is told which file, while it can still act");
    const gates = rows.filter((row) => row.step === "implement.preopen_gate");
    assert.equal(gates.length, 2);
    for (const gate of gates) {
      assert.equal(gate.result, "fail");
      assert.equal(gate.tree_committed, true);
      assert.deepEqual(gate.left_out, [LEFT_OUT]);
    }
    const refused = rows.find((row) => row.step === "pr.open_refused");
    assert.deepEqual(refused?.left_out, [LEFT_OUT]);
    assert.equal(refused?.passes_with_left_out, true, "the refusal says the task's files are what is missing");
  }
});

test("W1-T18788: a build that does not need the file it left out opens, and the worktree keeps the file", async (t) => {
  const { prompts, created, afterOpen, seen } = await build(t, { proof: `grep: NEW_TARGET in ${DECLARED}` });
  assert.equal(created.length, 1);
  assert.equal(prompts.length, 1, "nothing failed, so nobody is sent back");
  assert.ok(seen.some((one) => one.at === "proof"), "control: the proofs ran");
  assert.deepEqual(seen.filter((one) => one.text !== "[]\n"), [], "no check read the file the commit left out");
  assert.equal(afterOpen, "[\"NEW_TARGET\"]\n");
});

const git = (dir: string) => (args: string[]) => hostWorktreeGitAsync(dir, args);

/** A worktree with every kind of uncommitted change: edited, deleted, staged, new in a new directory, executable, a link. */
function withEveryChange(t: TestContext) {
  const repo = gitRepo({ kind: "left-out-files", scope: t });
  put(repo.dir, "edited.txt", "old\n");
  put(repo.dir, "data/deleted.txt", "gone\n");
  put(repo.dir, "staged.txt", "old\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed");
  put(repo.dir, "edited.txt", "new\n");
  rmSync(join(repo.dir, "data"), { recursive: true });
  put(repo.dir, "staged.txt", "new\n");
  repo.git("add", "staged.txt");
  put(repo.dir, "fresh/deep/tool.sh", "#!/bin/sh\n");
  chmodSync(join(repo.dir, "fresh/deep/tool.sh"), 0o755);
  symlinkSync("nowhere", join(repo.dir, "link"));
  return repo;
}
const statusOf = (repo: ReturnType<typeof gitRepo>) => repo.git("status", "--porcelain", "--untracked-files=all");
const heldDirs = (repo: ReturnType<typeof gitRepo>) => readdirSync(join(repo.dir, ".git")).filter((name) => name.startsWith("rmd-left-out-"));

test("W1-T18788: the check reads the commit alone and every uncommitted change comes back as it was", async (t) => {
  const repo = withEveryChange(t);
  const before = statusOf(repo);
  const reflog = repo.git("reflog");
  const answer = await withoutLeftOutFiles(repo.dir, git(repo.dir), async (found) => {
    assert.deepEqual([...found.paths].sort(), ["data/deleted.txt", "edited.txt", "fresh/deep/tool.sh", "link", "staged.txt"]);
    assert.equal(found.keptReason, undefined);
    assert.equal(statusOf(repo), "", "the tree is exactly the commit");
    assert.equal(existsSync(join(repo.dir, "fresh")), false, "no empty directory is left to be walked");
    assert.equal(readFileSync(join(repo.dir, "data/deleted.txt"), "utf8"), "gone\n");
    put(repo.dir, "edited.txt", "written by the check\n");
    return "checked";
  });
  assert.equal(answer, "checked");
  assert.equal(statusOf(repo), before, "the same files, staged and unstaged as they were");
  assert.equal(readFileSync(join(repo.dir, "edited.txt"), "utf8"), "new\n");
  assert.equal(existsSync(join(repo.dir, "data")), false);
  assert.equal(statSync(join(repo.dir, "fresh/deep/tool.sh")).mode & 0o777, 0o755);
  assert.equal(readlinkSync(join(repo.dir, "link")), "nowhere");
  assert.equal(repo.git("reflog"), reflog, "the reflog still says who made the head");
  assert.deepEqual(heldDirs(repo), []);
});

test("W1-T18788: a check that throws still gets the files put back", async (t) => {
  const repo = withEveryChange(t);
  const before = statusOf(repo);
  await assert.rejects(withoutLeftOutFiles(repo.dir, git(repo.dir), async () => { throw new Error("the check broke"); }), /the check broke/);
  assert.equal(statusOf(repo), before);
});

test("W1-T18788: files that cannot be set aside stay, and the check is told why", async (t) => {
  const repo = withEveryChange(t);
  const before = statusOf(repo);
  const found = async (run: (args: string[]) => Promise<string>): Promise<LeftOutFiles> => {
    const seen = await withoutLeftOutFiles(repo.dir, run, async (leftOut) => { assert.equal(statusOf(repo), before); return leftOut; });
    assert.equal(statusOf(repo), before);
    assert.deepEqual(heldDirs(repo), []);
    return seen;
  };
  const real = git(repo.dir);
  assert.match((await found(async (args) => { if (args[0] === "read-tree") throw new Error("no index"); return real(args); })).keptReason ?? "", /put back to its commit.*no index/);
  // Written as a file: newer git refuses to set MERGE_HEAD through update-ref.
  writeFileSync(join(repo.dir, ".git/MERGE_HEAD"), repo.git("rev-parse", "HEAD"));
  const open = await found(real);
  assert.match(open.keptReason ?? "", /merge is still open/);
  assert.deepEqual(Object.keys(leftOutLedgerFields(open)), ["left_out", "left_out_kept"]);
  rmSync(join(repo.dir, ".git/MERGE_HEAD"));
  rmSync(join(repo.dir, "link"));
  const uncopied = await withoutLeftOutFiles(repo.dir, async (args) =>
    args[0] === "status" ? "?? \0?? fresh/deep/tool.sh\0" : args.at(-1) === "index" ? `${(await real(args)).trim()}-missing\n` : real(args),
  async (leftOut) => leftOut);
  assert.match(uncopied.keptReason ?? "", /could not be copied/);
  assert.ok(existsSync(join(repo.dir, "fresh/deep/tool.sh")));
});

test("W1-T18788: a directory the check swapped for a link is never written through", async (t) => {
  const repo = withEveryChange(t);
  const outside = ownedFixtureDir(t, "rmd-w18788-outside-").dir;
  await assert.rejects(withoutLeftOutFiles(repo.dir, git(repo.dir), async () => { symlinkSync(outside, join(repo.dir, "fresh")); }),
    /could not be put back; they are kept in .*rmd-left-out-.*fresh is no longer a directory/);
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(heldDirs(repo).length, 1, "the files are kept where the error says");
  assert.ok(lstatSync(join(repo.dir, ".git", heldDirs(repo)[0]!, "files/fresh/deep/tool.sh")).isFile());
});

test("W1-T18788: the installed packages stay, and a clean tree is checked as it is", async (t) => {
  const repo = gitRepo({ kind: "left-out-clean", scope: t });
  put(repo.dir, "a.txt", "a\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed");
  symlinkSync("elsewhere", join(repo.dir, "node_modules"));
  const found = await withoutLeftOutFiles(repo.dir, git(repo.dir), async (leftOut) => {
    assert.equal(readlinkSync(join(repo.dir, "node_modules")), "elsewhere");
    return leftOut;
  });
  assert.deepEqual(found, { paths: [] });
  assert.deepEqual(leftOutLedgerFields(found), {});
});

test("W1-T18788: a build that left files out has its suite proofs run at the gate too", async () => {
  const pass: PreopenGateResult = { kind: "pass", durationMs: 1 };
  const criteria = [{ claim: "a", proof: "unit test: the reader finds it" }, { claim: "b", proof: "someone looks at it" }];
  let runs = 0;
  const failing = async () => { runs += 1; return { status: 1 }; };
  assert.deepEqual(await withFiledProofCheck(async () => pass, criteria, failing)("/w"), pass);
  assert.equal(runs, 0, "a build that left nothing out pays for no suite here");
  const gate = await withFiledProofCheck(async () => pass, criteria, failing, undefined, () => true)("/w");
  assert.equal(runs, 1, "prose is not a proof that runs");
  assert.deepEqual(gate.kind === "fail" ? gate.failedSteps : [], ["filed-proof: `unit test: the reader finds it` does not pass on your commit"]);
  const noTest = await withFiledProofCheck(async () => pass, criteria, async () => ({ status: 3 }), undefined, () => true)("/w");
  assert.equal(noTest.kind, "fail", "the test itself may be the file left out");
  assert.match(renderPreopenGatePrompt(["x"], false, {}, ["b.json"]), /your task declares it, commit it/);
  assert.doesNotMatch(renderPreopenGatePrompt(["x"], true), /does NOT hold/);
});

test("W1-T18788: a proof of a file that is not there fails only when the commit left that file out", async (t) => {
  const repo = gitRepo({ kind: "left-out-proof", scope: t });
  const asked = (leftOut: string[]) => failingWithoutLeftOutFiles(defaultProofRunnerAsync, () => leftOut)(PROOF, undefined, repo.dir);
  const [unrelated, left] = await Promise.all([asked(["other.json"]), asked([LEFT_OUT])]);
  assert.equal(unrelated.status, 4, "a file nobody wrote is still no evidence against the work");
  assert.equal(left.status, 1);
  assert.match(left.stdout ?? "", /the commit does not hold contracts\/targets\.json/);
  const stopped = { status: 4, error: "stopped at its bound" };
  assert.equal(await failingWithoutLeftOutFiles(async () => stopped, () => [LEFT_OUT])(PROOF, undefined, repo.dir), stopped);
  const suite = await failingWithoutLeftOutFiles(async () => ({ status: 4 }), () => [LEFT_OUT])("unit test: the reader finds it", undefined, repo.dir);
  assert.equal(suite.status, 4);
});

test("the files a proof needs are the fewest left-out files it passes with", async (t) => {
  const repo = withEveryChange(t);
  for (const name of ["a", "b", "c", "d"]) put(repo.dir, `${name}.txt`, name);
  const before = statusOf(repo);
  let leftOut: readonly string[] = [];
  await withoutLeftOutFiles(repo.dir, git(repo.dir), async ({ paths }) => { leftOut = paths; });
  const reads = (path: string) => existsSync(join(repo.dir, path)) ? readFileSync(join(repo.dir, path), "utf8") : undefined;
  const needs = (proofPasses: () => boolean, askable: (path: string) => boolean = () => true) =>
    leftOutFilesAProofNeeds(repo.dir, git(repo.dir), leftOut, askable, async () => proofPasses());
  assert.deepEqual((await needs(() => reads("edited.txt") === "new\n" && reads("c.txt") === "c"))?.sort(), ["c.txt", "edited.txt"]);
  assert.deepEqual(await needs(() => reads("d.txt") === "d"), ["d.txt"]);
  assert.equal(await needs(() => reads("c.txt") === "c", (path) => path !== "c.txt"), undefined, "it needs a file that may not be asked for");
  assert.equal(await needs(() => reads("data/deleted.txt") === undefined), undefined, "a file the worker deleted has nothing to save");
  assert.equal(await needs(() => true, () => false), undefined, "no file may be asked for");
  assert.equal(statusOf(repo), before, "every uncommitted change is back");
  put(repo.dir, ".git/MERGE_HEAD", `${repo.git("rev-parse", "HEAD")}\n`);
  assert.equal(await needs(() => true), undefined, "with a merge open the files stay in place, so nothing is known");
});
