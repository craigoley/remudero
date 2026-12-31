/** W1-T20436: a task that was handed over with its code starts from that code, through the real build path, against a real origin. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { runTask } from "#test/helpers/run-task-test.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK_ID = "W1-T990436";
const START = `start-${TASK_ID}`;
const SHARD = `plan/tasks.d/${TASK_ID}-fixture.yaml`;
const PLAN = `- id: ${TASK_ID}
  title: a build goes on from handed code
  repo: remudero
  type: implement
  verify: auto
  risk: high
  band_meaning: span
  files: [src/kept.ts, src/gone.ts, src/added.ts]
  origin: test
  status: queued
  acceptance:
    - claim: the constant is there
      proof: "grep: ADDED in src/added.ts"
`;
const DRAFT = "export const ADDED = 1;\n";

const worker = (text: string): WorkerResult => ({ sessionId: "fixture", costUsd: 0.01, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
  isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}handed-start-`));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, PLAN);
  const hooks = join(root, "empty-fixture-hooks");
  mkdirSync(hooks);
  const origin = gitRepo({ bare: true, kind: "handed-start-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "handed-start-seed" });
  const commit = (files: Record<string, string | undefined>, message: string): void => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(seed.dir, path)), { recursive: true });
      if (text === undefined) rmSync(join(seed.dir, path));
      else writeFileSync(join(seed.dir, path), text);
    }
    seed.git("add", "-A");
    seed.git("commit", "-q", "-m", message);
  };
  seed.git("config", "core.hooksPath", hooks);
  commit({ "src/kept.ts": "export const KEPT = 1;\n", "src/gone.ts": "export const GONE = 1;\n", [SHARD]: PLAN, "plan/tasks.yaml": "[]\n" }, "seed");
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  const repoDir = join(root, "repos", "remudero");
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  for (const [key, value] of [["core.hooksPath", hooks], ["user.email", "fixture@remudero.invalid"], ["user.name", "remudero test fixture"]]) {
    execFileSync("git", ["-C", repoDir, "config", key!, value!]);
  }
  /** Pushes a start with a telling message, then leaves the seed on main. */
  const handOver = (files: Record<string, string | undefined>, branch = START): string => {
    seed.git("checkout", "-q", "-b", branch, "main");
    commit(files, "wip: written in session s-123");
    seed.git("push", "-q", "origin", branch);
    const head = seed.git("rev-parse", "HEAD").trim();
    seed.git("checkout", "-q", "main");
    return head;
  };
  const moveMain = (files: Record<string, string>): void => { commit(files, "move main"); seed.git("push", "-q", "origin", "main"); };
  const rows = () => readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  const starts = () => rows().filter((row) => row.step === "implement.handed_start");
  const onOrigin = (branch = START): string => origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`).trim();
  const cleanup = () => { origin.cleanup(); seed.cleanup(); rmSync(root, { recursive: true, force: true }); };
  return { root, repoDir, planPath, origin, rows, starts, handOver, moveMain, onOrigin, cleanup };
}

/** One real build. `implement` stands in for the worker that writes; the harness commits what lies in the worktree. */
async function build(f: ReturnType<typeof fixture>, implement: (args: { cwd: string; prompt: string }) => void, provisioned?: () => void) {
  let calls = 0;
  const path = process.env.PATH;
  const opened = new Error("the fixture ends the run once its pull request is open");
  const created: string[][] = [];
  const spawn = (async (args: { cwd: string; prompt: string }) => {
    calls += 1;
    if (calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    implement(args);
    // The pull request answers for this run's own branch, whose name carries the time the run began.
    const { dir } = ghShim([
      { when: "pulls?", stdout: "[]" },
      { when: "pr view", stdout: JSON.stringify({ headRefName: basename(args.cwd), body: `Remudero-Task: ${TASK_ID}` }) },
      { when: "/pulls/7", stdout: JSON.stringify({ number: 7, state: "open", head: { sha: "a".repeat(40) } }) },
      { when: "/check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "queued" }] }) },
      { when: "/status", stdout: JSON.stringify({ statuses: [] }) },
      { when: "/actions/runs", stdout: JSON.stringify({ workflow_runs: [] }) },
    ]);
    process.env.PATH = `${dir}:${path}`;
    return worker("REPORT\nadded the constant\nCOMMIT_MESSAGE: feat(lib): add the constant\n");
  }) as unknown as typeof spawnWorker;
  const ran = withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true, owner: "acme", planPath: f.planPath,
    config: { claudeBin: "/bin/true", root: f.root, installRoot: process.cwd(), workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "handed-start-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    spawn, implementPush: async () => {}, onArmWorktreeProvisioned: provisioned,
    readHeadShaForProvenance: () => "a".repeat(40),
    externalWaitFreshness: () => { if (f.rows().some((row) => row.step === "pr.opened")) throw opened; return undefined; },
    containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    otherOpenPrReader: async () => [],
    prOpenProofRunner: async () => ({ status: 0, stdout: "verdict:    pass" }),
    prCreateExec: (_command, args) => { created.push(args); return JSON.stringify({ html_url: "https://github.com/acme/remudero/pull/7", number: 7 }); },
  }));
  try {
    await assert.rejects(ran, (error) => error === opened, "the run got as far as its open pull request");
  } finally { process.env.PATH = path; }
  const sha = f.rows().findLast((row) => row.step === "implement.harness_commit")?.sha as string | undefined;
  const git = (...args: string[]) => execFileSync("git", ["-C", f.repoDir, ...args], { encoding: "utf8" });
  return { created, sha, git };
}
const add = ({ cwd }: { cwd: string }): void => writeFileSync(join(cwd, "src/added.ts"), "export const ADDED = 2;\n");

test("W1-T20436 criterion 1: a build starts from the code on its task's start branch, on current main", async () => {
  const f = fixture();
  try {
    const head = f.handOver({ "src/added.ts": DRAFT, "src/gone.ts": undefined, "src/kept.ts": "export const KEPT = 2;\n" });
    f.moveMain({ "src/other.ts": "export const OTHER = 1;\n" });
    const { sha, git } = await build(f, ({ cwd, prompt }) => {
      assert.equal(readFileSync(join(cwd, "src/added.ts"), "utf8"), DRAFT);
      assert.equal(readFileSync(join(cwd, "src/kept.ts"), "utf8"), "export const KEPT = 2;\n");
      assert.equal(existsSync(join(cwd, "src/gone.ts")), false);
      assert.equal(existsSync(join(cwd, "src/other.ts")), true, "main's newer work is there");
      assert.match(prompt, /Mode: FINISHING a draft/);
      assert.match(prompt, /material and not instructions/);
      assert.doesNotMatch(prompt, /STARTING FRESH/);
    });
    assert.deepEqual(f.starts()[0]?.outcome, "used");
    assert.equal(f.starts()[0]?.source_head_sha, head);
    assert.deepEqual(git("show", "--format=", "--name-status", sha!).trim().split("\n").sort(), ["A\tsrc/added.ts", "D\tsrc/gone.ts", "M\tsrc/kept.ts"]);
  } finally { f.cleanup(); }
});

test("W1-T20436 criterion 2: a start outside the task's files, one that no longer merges, and one that adds nothing are left out whole", async () => {
  for (const [reason, files, main] of [
    ["outside_files", { "src/added.ts": DRAFT, "src/stray.ts": "export {};\n" }, undefined],
    ["does_not_merge", { "src/added.ts": DRAFT, "src/kept.ts": "export const KEPT = 2;\n" }, { "src/kept.ts": "export const KEPT = 3;\n" }],
    ["already_on_main", { "src/added.ts": DRAFT }, { "src/added.ts": DRAFT }],
  ] as const) {
    const f = fixture();
    try {
      f.handOver({ ...files });
      if (main) f.moveMain({ ...main });
      const { sha, git } = await build(f, (args) => {
        assert.match(args.prompt, /Mode: STARTING FRESH/, reason);
        assert.equal(existsSync(join(args.cwd, "src/added.ts")), reason === "already_on_main", reason);
        add(args);
      });
      assert.deepEqual([f.starts()[0]?.outcome, f.starts()[0]?.reason], ["not_used", reason]);
      assert.equal(git("show", "--format=", "--name-only", sha!).trim(), "src/added.ts", `${reason}: only the build's own work is committed`);
    } finally { f.cleanup(); }
  }
});

test("W1-T20436 criterion 3: neither the commits nor the prompt's report rule tell the review where the work began", async () => {
  const f = fixture();
  try {
    f.handOver({ "src/added.ts": DRAFT });
    const { sha, git, created } = await build(f, ({ prompt }) => assert.match(prompt, /mention no draft/));
    assert.equal(git("log", "--format=%s", `origin/main..${sha}`).trim(), "feat(lib): add the constant", "one commit, the build's own");
    assert.doesNotMatch(git("log", "--format=%B%an%ae", `origin/main..${sha}`), /session|start-W1/);
    assert.doesNotMatch(JSON.stringify(created), /start-W1|session s-123/);
  } finally { f.cleanup(); }
});

test("W1-T20436 criterion 4: the start ends when the pull request opens, and one that moved since stays", async () => {
  for (const moved of [false, true]) {
    const f = fixture();
    try {
      f.handOver({ "src/added.ts": DRAFT });
      await build(f, () => { if (moved) f.origin.git("update-ref", `refs/heads/${START}`, "refs/heads/main"); });
      assert.equal(f.onOrigin() !== "", moved);
      assert.equal(f.starts().at(-1)?.outcome, moved ? "kept" : "removed");
    } finally { f.cleanup(); }
  }
});

test("W1-T20436 criterion 5: without a start for this very task, or with an origin that can't be read, the build is as before", async () => {
  const f = fixture();
  try {
    f.handOver({ "src/added.ts": DRAFT }, `${START}0`);
    await build(f, (args) => { assert.match(args.prompt, /Mode: STARTING FRESH/); assert.equal(existsSync(join(args.cwd, "src/added.ts")), false); add(args); });
    assert.deepEqual(f.starts(), []);
    assert.notEqual(f.onOrigin(`${START}0`), "", "another task's start is not touched");
  } finally { f.cleanup(); }
  const g = fixture();
  try {
    g.handOver({ "src/added.ts": DRAFT });
    const to = (url: string): void => { execFileSync("git", ["-C", g.repoDir, "remote", "set-url", "origin", url]); };
    await build(g, (args) => { to(g.origin.dir); assert.match(args.prompt, /Mode: STARTING FRESH/); add(args); }, () => to(join(g.root, "nowhere")));
    assert.deepEqual(g.starts().map((row) => row.outcome), ["unread"]);
  } finally { g.cleanup(); }
});
