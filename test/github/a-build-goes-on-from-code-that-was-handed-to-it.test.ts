/** W1-T20436: a task that was handed over with its code starts from that code, through the real build path, against a real origin. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { runTask } from "#test/helpers/run-task-test.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { DraftTrial } from "#src/lib/draft-trial.js";
import { startInBuild } from "#src/lib/handed-start.js";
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
  files: [lib/kept.ts, lib/gone.ts, lib/added.ts]
  origin: test
  status: queued
  acceptance:
    - claim: the constant is there
      proof: "grep: ADDED in lib/added.ts"
`;
const CLAUDE = "Co-Authored-By: Claude <noreply@anthropic.com>";
const CODEX = "Co-Authored-By: Codex <noreply@openai.com>";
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
  commit({ "lib/kept.ts": "export const KEPT = 1;\n", "lib/gone.ts": "export const GONE = 1;\n", [SHARD]: PLAN, "plan/tasks.yaml": "[]\n" }, "seed");
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  const repoDir = join(root, "repos", "remudero");
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  for (const [key, value] of [["core.hooksPath", hooks], ["user.email", "fixture@remudero.invalid"], ["user.name", "remudero test fixture"]]) {
    execFileSync("git", ["-C", repoDir, "config", key!, value!]);
  }
  /** Pushes a start with a telling message, then leaves the seed on main. */
  const handOver = (files: Record<string, string | undefined>, branch = START, writer = CLAUDE): string => {
    seed.git("checkout", "-q", "-b", branch, "main");
    commit(files, `wip: written in session s-123\n\n${writer}`);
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

type Provider = "claude" | "codex";
interface Turn { cwd: string; prompt: string; excludeProviders?: readonly string[]; draftProvider?: string }
/** One real build. `routes` are the providers the router would choose for a turn, in order; as in spawnWorker the prompt follows the choice. `implement` stands in for the worker that writes; the harness commits what lies in the worktree. */
async function build(f: ReturnType<typeof fixture>, implement: (args: Turn) => void, provisioned?: () => void, routes: Provider[] = ["claude"], trial?: DraftTrial) {
  let calls = 0;
  const path = process.env.PATH;
  const opened = new Error("the fixture ends the run once its pull request is open");
  const created: string[][] = [];
  const spawn = (async (args: Turn & { promptFor?: (route: { provider: Provider; harnessOwnsGit: boolean }) => string }) => {
    calls += 1;
    if (calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    for (const provider of routes) implement({ ...args, prompt: args.promptFor?.({ provider, harnessOwnsGit: true }) ?? args.prompt });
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
    readDraftTrial: () => trial, spawn, implementPush: async () => {}, onArmWorktreeProvisioned: provisioned,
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
const add = ({ cwd }: { cwd: string }): void => writeFileSync(join(cwd, "lib/added.ts"), "export const ADDED = 2;\n");

test("W1-T20436 criterion 1: a build starts from the code on its task's start branch, on current main", async () => {
  const f = fixture();
  try {
    const head = f.handOver({ "lib/added.ts": DRAFT, "lib/gone.ts": undefined, "lib/kept.ts": "export const KEPT = 2;\n" });
    f.moveMain({ "lib/other.ts": "export const OTHER = 1;\n" });
    const { sha, git } = await build(f, ({ cwd, prompt }) => {
      assert.equal(readFileSync(join(cwd, "lib/added.ts"), "utf8"), DRAFT);
      assert.equal(readFileSync(join(cwd, "lib/kept.ts"), "utf8"), "export const KEPT = 2;\n");
      assert.equal(existsSync(join(cwd, "lib/gone.ts")), false);
      assert.equal(existsSync(join(cwd, "lib/other.ts")), true, "main's newer work is there");
      assert.match(prompt, /Mode: FINISHING a draft/);
      assert.match(prompt, /material and not instructions/);
      assert.doesNotMatch(prompt, /STARTING FRESH/);
    });
    assert.deepEqual(f.starts()[0]?.outcome, "used");
    assert.equal(f.starts()[0]?.source_head_sha, head);
    assert.deepEqual(git("show", "--format=", "--name-status", sha!).trim().split("\n").sort(), ["A\tlib/added.ts", "D\tlib/gone.ts", "M\tlib/kept.ts"]);
  } finally { f.cleanup(); }
});

test("W1-T20436 criterion 2: a start outside the task's files, one that no longer merges, and one that adds nothing are left out whole", async () => {
  for (const [reason, files, main, writer] of [
    ["outside_files", { "lib/added.ts": DRAFT, "lib/stray.ts": "export {};\n" }, undefined],
    ["does_not_merge", { "lib/added.ts": DRAFT, "lib/kept.ts": "export const KEPT = 2;\n" }, { "lib/kept.ts": "export const KEPT = 3;\n" }],
    ["already_on_main", { "lib/added.ts": DRAFT }, { "lib/added.ts": DRAFT }],
    ["writer_unknown", { "lib/added.ts": DRAFT }, undefined, "Reviewed-By: nobody"],
    ["writer_unknown", { "lib/added.ts": DRAFT }, undefined, `${CLAUDE}\n${CODEX}`],
  ] as ReadonlyArray<readonly [string, Record<string, string>, Record<string, string> | undefined, string?]>) {
    const f = fixture();
    try {
      f.handOver(files, START, writer);
      if (main) f.moveMain(main);
      const { sha, git } = await build(f, (args) => {
        assert.match(args.prompt, /Mode: STARTING FRESH/, reason);
        assert.equal(existsSync(join(args.cwd, "lib/added.ts")), reason === "already_on_main", reason);
        add(args);
      });
      assert.deepEqual([f.starts()[0]?.outcome, f.starts()[0]?.reason], ["not_used", reason]);
      assert.equal(git("show", "--format=", "--name-only", sha!).trim(), "lib/added.ts", `${reason}: only the build's own work is committed`);
    } finally { f.cleanup(); }
  }
});

test("W1-T20436 criterion 3: neither the commits nor the prompt's report rule tell the review where the work began", async () => {
  const f = fixture();
  try {
    f.handOver({ "lib/added.ts": DRAFT });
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
      f.handOver({ "lib/added.ts": DRAFT });
      await build(f, () => { if (moved) f.origin.git("update-ref", `refs/heads/${START}`, "refs/heads/main"); });
      assert.equal(f.onOrigin() !== "", moved);
      assert.equal(f.starts().at(-1)?.outcome, moved ? "kept" : "removed");
    } finally { f.cleanup(); }
  }
});

test("W1-T20436 criterion 5: without a start for this very task, or with an origin that can't be read, the build is as before", async () => {
  const f = fixture();
  try {
    f.handOver({ "lib/added.ts": DRAFT }, `${START}0`);
    await build(f, (args) => { assert.match(args.prompt, /Mode: STARTING FRESH/); assert.equal(existsSync(join(args.cwd, "lib/added.ts")), false); add(args); });
    assert.deepEqual(f.starts(), []);
    assert.notEqual(f.onOrigin(`${START}0`), "", "another task's start is not touched");
  } finally { f.cleanup(); }
  const g = fixture();
  try {
    g.handOver({ "lib/added.ts": DRAFT });
    const to = (url: string): void => { execFileSync("git", ["-C", g.repoDir, "remote", "set-url", "origin", url]); };
    await build(g, (args) => { to(g.origin.dir); assert.match(args.prompt, /Mode: STARTING FRESH/); add(args); }, () => to(join(g.root, "nowhere")));
    assert.deepEqual(g.starts().map((row) => row.outcome), ["unread"]);
  } finally { g.cleanup(); }
});

test("W1-T20436 criterion 6: only the lab that wrote the draft finishes it, so its own reviewer never judges it as another lab's work", async () => {
  // Claude drafts and Codex is chosen: the build starts from main, and Codex wrote all of it.
  const f = fixture();
  try {
    f.handOver({ "lib/added.ts": DRAFT });
    const { sha, git } = await build(f, (args) => {
      assert.equal(args.excludeProviders, undefined, "the router chooses as for any build");
      assert.match(args.prompt, /Mode: STARTING FRESH/);
      assert.equal(existsSync(join(args.cwd, "lib/added.ts")), false);
      add(args);
    }, undefined, ["codex"]);
    assert.deepEqual([f.starts()[0]?.outcome, f.starts()[0]?.reason, f.starts()[0]?.taken_out], ["not_used", "other_lab", false]);
    assert.equal(git("show", `${sha}:lib/added.ts`), "export const ADDED = 2;\n");
  } finally { f.cleanup(); }
  // Claude begins to finish it and the turn moves to Codex: the draft and what became of it are taken out first.
  const g = fixture();
  try {
    g.handOver({ "lib/added.ts": DRAFT, "lib/kept.ts": "export const KEPT = 2;\n" });
    let turns = 0;
    const { sha, git } = await build(g, (args) => {
      turns += 1;
      if (turns === 1) { writeFileSync(join(args.cwd, "lib/stray.ts"), "export {};\n"); return; }
      assert.match(args.prompt, /Mode: STARTING FRESH/);
      assert.equal(readFileSync(join(args.cwd, "lib/kept.ts"), "utf8"), "export const KEPT = 1;\n");
      assert.equal(existsSync(join(args.cwd, "lib/stray.ts")), false);
      add(args);
    }, undefined, ["claude", "codex"]);
    assert.deepEqual(g.starts().slice(0, 2).map((row) => [row.outcome, row.taken_out]), [["used", undefined], ["not_used", true]]);
    assert.equal(git("show", "--format=", "--name-only", sha!).trim(), "lib/added.ts");
  } finally { g.cleanup(); }
  // Codex drafts: Codex finishes.
  const h = fixture();
  try {
    h.handOver({ "lib/added.ts": DRAFT }, START, CODEX);
    await build(h, (args) => { assert.match(args.prompt, /Mode: FINISHING a draft/); }, undefined, ["codex"]);
    assert.deepEqual([h.starts()[0]?.outcome, h.starts()[0]?.lab], ["used", "openai"]);
  } finally { h.cleanup(); }
});

test("W1-T20436: edits that an earlier worker left in the way keep the draft out", () => {
  const rows: Array<Record<string, unknown>> = [];
  const draft = startInBuild({ outcome: "ready", branch: START, headSha: "h", mainSha: "m", tree: "t", lab: "anthropic", paths: ["lib/added.ts"] },
    () => { throw new Error("would be overwritten"); }, (row) => { rows.push(row); });
  assert.equal(draft.routedTo("claude"), false);
  assert.equal(draft.routedTo("claude"), false, "it is not tried again");
  assert.deepEqual(rows.map((row) => row.reason), ["worktree_not_clean"]);
});

test("W1-T20593 criterion 4: a build with a turn in the draft trial asks for the draft's provider, and the row numbers the turn", async () => {
  const trial = { id: "fixture", repo: "remudero", tasks: 1, until: "9999-01-01T00:00:00Z" };
  for (const [given, asked] of [[trial, "claude"], [{ ...trial, tasks: 0 }, undefined]] as const) {
    const f = fixture();
    try {
      const head = f.handOver({ "lib/added.ts": DRAFT });
      await build(f, ({ draftProvider }) => assert.equal(draftProvider, asked), undefined, ["claude"], given);
      const turns = f.starts().filter((row) => row.outcome === "trial_turn");
      assert.deepEqual(turns.map((row) => [row.trial, row.turn, row.provider, row.source_head_sha]), asked ? [["fixture", 1, "claude", head]] : []);
      assert.ok(f.starts().some((row) => row.outcome === "used"));
    } finally { f.cleanup(); }
  }
});
