// W1-T7808 (10-10 22:26Z) and W1-T7837 (10-11 04:51Z) ended no_pr restart_checkpoint_failed: the W1-T7697 checkpoint
// committed only task.files, then refused the whole yield because the worker had also touched a path outside them, and
// nothing was pushed. A checkpoint now keeps every worker change and NAMES the undeclared ones; scope stays the ordinary
// push path's to judge. Every fixture here is a real gitRepo() clone of a bare origin.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { sandboxPlaceholderPaths } from "#src/lib/porcelain-status.js";
import { QuietRoundEndedError, type QuietWatchdogOptions } from "#src/lib/quiet-worker-watchdog.js";
import { commitCodexWriterEdits, spawnCodexWorker } from "#src/lib/worker-provider.js";
import { worktreeAdd } from "#src/lib/worker.js";
import * as runTask from "#src/run-task.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";


const TASK = "W1-T8008";

/** A working clone of a bare origin, on a run branch already pushed once. */
function rig() {
  const origin = gitRepo({ bare: true, kind: "t8008-origin" });
  const seed = gitRepo({ kind: "t8008-seed" });
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const work = gitRepo({ cloneFrom: origin.dir, kind: "t8008-work" });
  const branch = `run-${TASK}-1`;
  // The harness's git runs without the fixture's env, so the committer is the clone's own config.
  work.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  work.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  work.git("checkout", "--quiet", "-b", branch);
  work.git("push", "--quiet", "origin", branch);
  return { origin, work, branch };
}

function write(dir: string, path: string, body: string): void {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), body);
}

const files = (repo: { git: (...args: string[]) => string }, ref: string): string[] =>
  repo.git("ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);

test("W1-T8008: a yield checkpoint keeps and pushes undeclared work", async () => {
  const { origin, work, branch } = rig();
  write(work.dir, "src/declared.ts", "export const a = 1;\n");
  write(work.dir, "test/clock-sweep.test.ts", "export const b = 2;\n");
  const result = await withLiveWritesAllowed(() =>
    runTask.commitAndPushRestartCheckpoint(work.dir, { files: ["src/declared.ts"], acceptance: [] }, TASK, "worker"));
  assert.deepEqual(result.undeclared, ["test/clock-sweep.test.ts"]);
  // Both files reached the ORIGIN branch, in one checkpoint commit on top of the pushed tip.
  const tip = origin.git("rev-parse", branch);
  assert.deepEqual(files(origin, tip), ["src/declared.ts", "test/clock-sweep.test.ts"]);
  assert.equal(origin.git("rev-list", "--count", `${branch}`), "2");
  assert.equal(work.git("rev-parse", "HEAD"), tip);
  assert.equal(work.git("status", "--porcelain"), "");
  // A task that declares no files at all still keeps the work.
  write(work.dir, "docs/note.md", "x\n");
  const none = await withLiveWritesAllowed(() =>
    runTask.commitAndPushRestartCheckpoint(work.dir, { files: [], acceptance: [] }, TASK, "worker"));
  assert.deepEqual(none.undeclared, ["docs/note.md"]);
  assert.ok(files(origin, origin.git("rev-parse", branch)).includes("docs/note.md"));
});

test("W1-T8008: the handoff names the undeclared paths", async () => {
  const { work, branch } = rig();
  write(work.dir, "src/declared.ts", "export const a = 1;\n");
  write(work.dir, "src/lib/ledger.ts", "export const c = 3;\n");
  write(work.dir, "test/classify.test.ts", "export const d = 4;\n");
  const { undeclared } = await withLiveWritesAllowed(() =>
    runTask.commitAndPushRestartCheckpoint(work.dir, { files: ["src/declared.ts"], acceptance: [] }, TASK, "worker"));
  const expected = ["src/lib/ledger.ts", "test/classify.test.ts"];
  assert.deepEqual([...undeclared], expected);
  // The commit message's [remudero-context] block names them, ahead of the trailer.
  const message = work.git("log", "-1", "--format=%B");
  assert.match(message, /\[remudero-context\][\s\S]*undeclared: src\/lib\/ledger\.ts, test\/classify\.test\.ts\n\nRemudero-Task: W1-T8008/);
  // The yield's handoff rows carry the exact list.
  const headSha = work.git("rev-parse", "HEAD");
  const rows = runTask.freshnessYieldRows({ waitingOn: "worker", branch, headSha, undeclared, recycle: "PAUSE requested" });
  assert.deepEqual(rows.map((row) => row.step), ["run.freshness_handoff", "verdict"]);
  for (const row of rows) assert.deepEqual(row.fields.undeclared_paths, expected);
  assert.equal(rows[1].fields.reason, "freshness_yield");
  // No undeclared paths: no field.
  const clean = runTask.freshnessYieldRows({ waitingOn: "worker", branch, headSha, undeclared: [], recycle: "PAUSE requested" });
  for (const row of clean) assert.equal("undeclared_paths" in row.fields, false);
  // The quiet-worker receipt carries the same list through to its handoff rows.
  const quiet = runTask.roundEndedHandoffRows({ checkpointSha: headSha, reason: "stalled", undeclaredPaths: expected }, branch);
  assert.deepEqual(quiet[0].fields.undeclared_paths, expected);
  const recycle = runTask.roundEndedHandoffRows({ checkpointSha: headSha, reason: "r", trigger: "recycle", undeclaredPaths: expected }, branch);
  assert.deepEqual(recycle.map((row) => row.fields.undeclared_paths), [expected, expected]);
});

/** The quiet-worker watchdog's endRound, over the REAL commit and push, on the fixture clone. */
function quietEndRound(cwd: string) {
  const captured: QuietWatchdogOptions[] = [];
  const watch = {
    enabled: true, taskId: TASK, runId: `${TASK}-1`, ledgerPath: "/state/ledger.ndjson", fallbackBoundMs: 60_000,
    spawnArgs: { cwd, settingsFile: join(cwd, "settings.json") } as never,
    task: { files: ["src/declared.ts"], acceptance: [] } as never,
    provider: () => "claude", log: () => {},
  };
  const handle = { observer: () => {}, tick: async () => {}, start: () => () => {} };
  const spawn = runTask.watchDispatchSpawn((async () => { throw new Error("The operation was aborted"); }) as never, watch,
    { runWatchdog: ((options: QuietWatchdogOptions) => { captured.push(options); return handle; }) as never });
  return { spawn, endRound: (trigger?: "recycle" | "restart") => captured[0].endRound!("stalled", trigger) };
}

test("W1-T19841: a restart checkpoint leaves out the task's own scratch files and keeps other undeclared work", async () => {
  for (const quiet of [false, true]) {
    const { origin, work, branch } = rig();
    write(work.dir, `.${TASK}`, "scratch at the root\n");
    write(work.dir, `.${TASK.toLowerCase()}-build/out.log`, "scratch in a folder\n");
    write(work.dir, "src/declared.ts", "export const a = 1;\n");
    write(work.dir, "docs/undeclared.md", "keep this too\n");
    if (quiet) {
      const ended = await withLiveWritesAllowed(() => quietEndRound(work.dir).endRound("restart"));
      assert.equal(ended.ended, true, ended.reason);
    } else {
      const result = await withLiveWritesAllowed(() => runTask.commitAndPushRestartCheckpoint(
        work.dir, { files: ["src/declared.ts"] }, TASK, "worker"));
      assert.deepEqual(result.undeclared, ["docs/undeclared.md"]);
    }
    assert.deepEqual(files(origin, branch), ["docs/undeclared.md", "src/declared.ts"]);
    assert.equal(work.git("status", "--porcelain", "--untracked-files=all").split("\n").length, 2);
  }
});

test("W1-T19841: another task's entry, a tracked, a declared or a nested file is still saved", async () => {
  const { origin, work, branch } = rig();
  const tracked = `.${TASK}-tracked`;
  write(work.dir, tracked, "before\n");
  write(work.dir, `.${TASK}-mixed/tracked`, "before\n");
  work.git("add", tracked, `.${TASK}-mixed/tracked`);
  work.git("commit", "--quiet", "-m", "seed tracked scratch-shaped entries");
  const kept = [tracked, `.${TASK}-mixed/tracked`, `.${TASK}-declared`, `.${TASK}-folder/child`,
    `.${TASK}-partial/declared`, ".W1-T369/out", ".W1-T80089/out", ".W1-T8008a/out", `nested/.${TASK}/out`];
  for (const path of kept) write(work.dir, path, "keep\n");
  write(work.dir, `.${TASK}-mixed/untracked`, "omit\n");
  write(work.dir, `.${TASK}-partial/other`, "omit\n");
  const result = await withLiveWritesAllowed(() => runTask.commitAndPushRestartCheckpoint(work.dir,
    { files: [`.${TASK}-declared`, `.${TASK}-folder/`, `.${TASK}-partial/declared`] }, TASK, "worker"));
  assert.deepEqual(files(origin, branch), kept.sort());
  assert.equal(origin.git("show", `${branch}:${tracked}`), "keep");
  assert.deepEqual(result.omittedScratch, { entries: [`.${TASK}-mixed`, `.${TASK}-partial`], files: 2, bytes: 10 });

  // A normal worker commit does not apply the restart-only exclusion, even when given the id.
  const ordinary = runTask.commitWorkerEdits(work.dir, ["src/declared.ts"], "feat: ordinary worker edit", {}, [], { taskId: TASK });
  assert.equal(ordinary.committed, false);
  assert.deepEqual(ordinary.undeclared, [`.${TASK}-mixed/untracked`, `.${TASK}-partial/other`]);
  assert.equal(ordinary.omittedScratch, undefined);
  // A legacy caller with no task id still saves every undeclared change.
  const legacy = runTask.commitWorkerEdits(work.dir, [], "chore(checkpoint): legacy caller", {}, [], { checkpoint: true });
  assert.equal(legacy.committed, true);
  assert.equal(legacy.omittedScratch, undefined);
  assert.ok(files(work, "HEAD").includes(`.${TASK}-mixed/untracked`));
});

test("W1-T20790 criterion 1: a restart save leaves out hidden root entries that carry the task's number", async () => {
  const { origin, work, branch } = rig();
  const own = TASK.split("-")[1]!; // T8008
  const scratch = [`.${own.toLowerCase()}-vitest-data/vitest/.vitest-secret-token`, `.vitest-${own.toLowerCase()}/vitest/.vitest-secret-token`, `.cache_${own}.log`, `.${own}`];
  for (const path of scratch) write(work.dir, path, "omit\n");
  write(work.dir, "docs/kept.md", "keep\n");
  const result = await withLiveWritesAllowed(() => runTask.commitAndPushRestartCheckpoint(work.dir, { files: [] }, TASK, "worker"));
  assert.deepEqual(files(origin, branch), ["docs/kept.md"]);
  assert.deepEqual([...result.omittedScratch!.entries].sort(), scratch.map((path) => path.split("/")[0]!).sort());
  assert.equal(result.omittedScratch!.files, scratch.length);
});

test("W1-T20790 criterion 2: another number and a visible entry are still saved", async () => {
  const { origin, work, branch } = rig();
  const own = TASK.split("-")[1]!.toLowerCase();
  const kept = [`.${own}9-data/out`, `.${own.slice(0, -1)}-data/out`, `.x${own}-data/out`, `.${own}a/out`, `${own}-data/out`, `.github/${own}-data/out`];
  for (const path of kept) write(work.dir, path, "keep\n");
  const result = await withLiveWritesAllowed(() => runTask.commitAndPushRestartCheckpoint(work.dir, { files: [] }, TASK, "worker"));
  assert.deepEqual(files(origin, branch), kept.sort());
  assert.equal(result.omittedScratch, undefined);
});

test("W1-T19841: the handoff names the scratch entries left out and their total size", async () => {
  for (const onlyScratch of [false, true]) {
    for (const trigger of ["boundary", "quiet", "recycle", "restart"] as const) {
      const { origin, work, branch } = rig();
      const before = work.git("rev-parse", "HEAD");
      write(work.dir, `.${TASK}-out/a`, "abc");
      write(work.dir, `.${TASK}-out/b`, "é");
      write(work.dir, `.${TASK}.log`, "1234");
      if (!onlyScratch) write(work.dir, "docs/kept.md", "undeclared\n");
      const expected = { entries: [`.${TASK}-out`, `.${TASK}.log`], files: 3, bytes: 9 };
      let rows: ReturnType<typeof runTask.freshnessYieldRows> = [];
      if (trigger === "boundary") {
        const result = await withLiveWritesAllowed(() => runTask.commitAndPushRestartCheckpoint(work.dir, { files: [] }, TASK, "worker"));
        assert.deepEqual(result.omittedScratch, expected);
        rows = runTask.freshnessYieldRows({ waitingOn: "worker", branch, headSha: work.git("rev-parse", "HEAD"), ...result,
          freshness: { oldSha: before, newSha: "new-main" } });
      } else {
        const watchdog = quietEndRound(work.dir);
        const ended = await withLiveWritesAllowed(() => watchdog.endRound(trigger === "quiet" ? undefined : trigger));
        assert.equal(ended.ended, true, ended.reason);
        await assert.rejects(watchdog.spawn({} as never), (error) => {
          assert.ok(error instanceof QuietRoundEndedError);
          assert.deepEqual(error.detail.omittedScratch, expected);
          rows = runTask.roundEndedHandoffRows(error.detail, branch);
          return true;
        });
      }
      assert.equal(rows.length, trigger === "quiet" ? 1 : 2);
      for (const row of rows) {
        assert.deepEqual(row.fields.omitted_scratch_entries, expected.entries);
        assert.equal(row.fields.omitted_scratch_files, expected.files);
        assert.equal(row.fields.omitted_scratch_bytes, expected.bytes);
        assert.deepEqual(row.fields.undeclared_paths, onlyScratch ? undefined : ["docs/kept.md"]);
      }
      assert.deepEqual(files(origin, branch), onlyScratch ? [] : ["docs/kept.md"]);
      assert.equal(origin.git("rev-parse", branch), work.git("rev-parse", "HEAD"));
      if (onlyScratch) assert.equal(work.git("rev-parse", "HEAD"), before, "scratch alone creates no commit");
    }
  }
});

test("W1-T8008: a quiet-worker checkpoint keeps undeclared work", async () => {
  const { origin, work, branch } = rig();
  write(work.dir, "src/declared.ts", "export const a = 1;\n");
  write(work.dir, "test/clock-sweep.test.ts", "export const b = 2;\n");
  const rigged = quietEndRound(work.dir);
  const ended = await withLiveWritesAllowed(() => rigged.endRound());
  assert.equal(ended.ended, true, String(ended.reason));
  assert.equal(ended.checkpointSha, origin.git("rev-parse", branch));
  assert.deepEqual(files(origin, branch), ["src/declared.ts", "test/clock-sweep.test.ts"]);
  await assert.rejects(rigged.spawn({} as never), (error) => {
    assert.ok(error instanceof QuietRoundEndedError);
    assert.deepEqual(error.detail.undeclaredPaths, ["test/clock-sweep.test.ts"]);
    return true;
  });
});

test("W1-T8008: a conflicted file still refuses the checkpoint", async () => {
  const { origin, work, branch } = rig();
  const before = origin.git("rev-parse", branch);
  write(work.dir, "src/declared.ts", "export const a = 1;\n");
  write(work.dir, "src/other.ts", "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n");
  work.git("add", "-N", "src/other.ts");
  await assert.rejects(
    withLiveWritesAllowed(() => runTask.commitAndPushRestartCheckpoint(work.dir, { files: ["src/declared.ts"], acceptance: [] }, TASK, "worker")),
    /restart checkpoint refused: leftover conflict markers in src\/other\.ts/);
  assert.equal(origin.git("rev-parse", branch), before, "nothing was pushed");
  assert.equal(work.git("rev-parse", "HEAD"), before, "nothing was committed");
  const ended = await withLiveWritesAllowed(() => quietEndRound(work.dir).endRound());
  assert.equal(ended.ended, false);
  assert.match(String(ended.reason), /checkpoint refused: leftover conflict markers in src\/other\.ts/);

  // An undeclared path a merge left UNMERGED refuses by name too, even once its markers are gone from disk:
  // the checkpoint never resolves a conflict on the worker's behalf (design item 4).
  const merged = rig();
  merged.work.git("checkout", "--quiet", "-b", "side", "main");
  write(merged.work.dir, "src/shared.ts", "theirs\n");
  merged.work.git("add", "src/shared.ts");
  merged.work.git("commit", "--quiet", "-m", "side");
  merged.work.git("checkout", "--quiet", merged.branch);
  write(merged.work.dir, "src/shared.ts", "ours\n");
  merged.work.git("add", "src/shared.ts");
  merged.work.git("commit", "--quiet", "-m", "ours");
  assert.throws(() => merged.work.git("merge", "--quiet", "side"));
  write(merged.work.dir, "src/shared.ts", "resolved on disk, still unmerged in the index\n");
  write(merged.work.dir, "src/declared.ts", "export const a = 1;\n");
  const mergedBefore = merged.origin.git("rev-parse", merged.branch);
  await assert.rejects(
    withLiveWritesAllowed(() => runTask.commitAndPushRestartCheckpoint(merged.work.dir, { files: ["src/declared.ts"], acceptance: [] }, TASK, "worker")),
    /restart checkpoint refused: unresolved merge conflict outside the declared paths in src\/shared\.ts/);
  assert.equal(merged.origin.git("rev-parse", merged.branch), mergedBefore, "nothing was pushed");
});

const BODY = Array.from({ length: 20 }, (_, i) => `export const line${i} = ${i};\n`).join("");

test("W1-T18516: a checkpoint keeps a staged rename, and its commit deletes the old path", async () => {
  const { origin, work, branch } = rig();
  write(work.dir, "test/review/old-name.test.ts", BODY);
  work.git("add", "-A");
  work.git("commit", "--quiet", "-m", "seed the test");
  work.git("mv", "test/review/old-name.test.ts", "test/review/new-name.test.ts");
  write(work.dir, "src/declared.ts", "export const a = 1;\n");
  assert.match(work.git("status", "--porcelain", "-z"), /R {2}test\/review\/new-name\.test\.ts\0test\/review\/old-name\.test\.ts\0/);
  const rigged = quietEndRound(work.dir);
  const ended = await withLiveWritesAllowed(() => rigged.endRound());
  assert.equal(ended.ended, true, String(ended.reason));
  assert.deepEqual(files(origin, branch), ["src/declared.ts", "test/review/new-name.test.ts"]);
  assert.equal(work.git("status", "--porcelain"), "");
  await assert.rejects(rigged.spawn({} as never), (error) => {
    assert.ok(error instanceof QuietRoundEndedError);
    assert.deepEqual(error.detail.undeclaredPaths, ["test/review/new-name.test.ts", "test/review/old-name.test.ts"]);
    return true;
  });
});

test("W1-T18516: a checkpoint keeps a rename whose old path holds a new file", async () => {
  const { origin, work, branch } = rig();
  write(work.dir, "test/moved.test.ts", BODY);
  work.git("add", "-A");
  work.git("commit", "--quiet", "-m", "seed the test");
  work.git("mv", "test/moved.test.ts", "test/moved-to.test.ts");
  write(work.dir, "test/moved.test.ts", "export const fresh = true;\n");
  const rigged = quietEndRound(work.dir);
  const ended = await withLiveWritesAllowed(() => rigged.endRound());
  assert.equal(ended.ended, true, String(ended.reason));
  assert.equal(origin.git("show", `${branch}:test/moved.test.ts`), "export const fresh = true;");
  assert.deepEqual(files(origin, branch), ["test/moved-to.test.ts", "test/moved.test.ts"]);
});

test("W1-T18516: a checkpoint keeps a staged copy and leaves its source alone", async () => {
  const { origin, work, branch } = rig();
  write(work.dir, "src/source.ts", BODY);
  work.git("add", "-A");
  work.git("commit", "--quiet", "-m", "seed the source");
  work.git("config", "status.renames", "copies");
  write(work.dir, "src/copy.ts", BODY);
  write(work.dir, "src/source.ts", `${BODY}export const more = 1;\n`); // git names a copy only of a source changed beside it
  work.git("add", "-A");
  assert.match(work.git("status", "--porcelain", "-z"), /C {2}src\/copy\.ts\0src\/source\.ts\0/);
  const rigged = quietEndRound(work.dir);
  const ended = await withLiveWritesAllowed(() => rigged.endRound());
  assert.equal(ended.ended, true, String(ended.reason));
  assert.deepEqual(files(origin, branch), ["src/copy.ts", "src/source.ts"]);
  assert.equal(work.git("status", "--porcelain"), "");
});

// W1-T18810: an agent's sandbox makes empty files at the config names it write-protects and removes them when its command
// ends. A restart ends the worker in the middle of a command, so the checkpoint committed 22 of them: wild-trails #276,
// and remudero-console #2836, which merged them.
/** The 22 files of wild-trails #276. */
const LEFT_BEHIND = [
  ".bash_profile", ".bashrc", ".claude/agents", ".claude/commands", ".claude/hooks", ".claude/launch.json", ".claude/loop.md",
  ".claude/output-styles", ".claude/routines", ".claude/scheduled_tasks.json", ".claude/settings.json", ".claude/settings.local.json",
  ".claude/skills", ".claude/workflows", ".gitconfig", ".gitmodules", ".mcp.json", ".profile", ".ripgreprc", ".vscode", ".zprofile", ".zshrc",
];

/** The rig with those files in the worktree, beside the worker's one edit. */
function interrupted(edit = true) {
  const built = rig();
  if (edit) write(built.work.dir, "src/declared.ts", "export const a = 1;\n");
  for (const path of LEFT_BEHIND) write(built.work.dir, path, "");
  return built;
}

const saveForRestart = (dir: string, declared: string[]) => withLiveWritesAllowed(() =>
  runTask.commitAndPushRestartCheckpoint(dir, { files: declared, acceptance: [] }, TASK, "worker"));

test("W1-T18810: a restart checkpoint leaves out the sandbox's empty files", async () => {
  const { origin, work, branch } = interrupted();
  write(work.dir, "docs/note.md", "undeclared work is still kept\n");
  const { undeclared } = await saveForRestart(work.dir, ["src/declared.ts"]);
  assert.deepEqual(files(origin, branch), ["docs/note.md", "src/declared.ts"]);
  assert.deepEqual(undeclared, ["docs/note.md"]);
  assert.doesNotMatch(work.git("log", "-1", "--format=%B"), /bashrc/);

  const recycled = interrupted();
  const ended = await withLiveWritesAllowed(() => quietEndRound(recycled.work.dir).endRound("recycle"));
  assert.equal(ended.ended, true, String(ended.reason));
  assert.deepEqual(files(recycled.origin, recycled.branch), ["src/declared.ts"]);
});

test("W1-T18810: a worker that left only those files is ended without a commit", async () => {
  const { origin, work, branch } = interrupted(false);
  const before = work.git("rev-parse", "HEAD");
  assert.deepEqual((await saveForRestart(work.dir, ["src/declared.ts"])).undeclared, []);
  const ended = await withLiveWritesAllowed(() => quietEndRound(work.dir).endRound("recycle"));
  assert.equal(ended.ended, true, String(ended.reason));
  assert.equal(ended.checkpointSha, before);
  assert.equal(origin.git("rev-parse", branch), before);
});

/** A worktree the harness cut, the only kind it commits a Codex writer's edits in. */
function codexTree() {
  const origin = gitRepo({ bare: true, kind: "t18810-codex-origin" });
  const seed = gitRepo({ kind: "t18810-codex", seedCommit: true, branch: "main" });
  seed.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  seed.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const tree = join(seed.dir, "wt");
  worktreeAdd(seed.dir, tree, "codex-writer");
  return { seed, tree };
}

test("W1-T18810: a declared, filled or tracked config file is still saved", async () => {
  const { origin, work, branch } = interrupted();
  write(work.dir, ".mcp.json", '{ "mcpServers": {} }\n');
  await saveForRestart(work.dir, ["src/declared.ts", ".vscode"]);
  assert.deepEqual(files(origin, branch), [".mcp.json", ".vscode", "src/declared.ts"]);
  write(work.dir, ".mcp.json", ""); // tracked now, so emptying it is the worker's own edit
  await saveForRestart(work.dir, []);
  assert.equal(origin.git("show", `${branch}:.mcp.json`), "");
  // The sandbox's files sit directly in .claude, so an empty marker file further down is the worker's own.
  assert.deepEqual([...sandboxPlaceholderPaths(work.dir, "?? .claude/agents\0?? .claude/templates/.gitkeep\0")], [".claude/agents"]);
  // A file that went away after the status was read cannot be staged either.
  assert.deepEqual([...sandboxPlaceholderPaths(work.dir, "?? .bashrc\0?? .gone\0?? .zshrc-gone\0")], [".bashrc"]);
  assert.deepEqual([...sandboxPlaceholderPaths(join(work.dir, "src"), "?? .bashrc\0")], [".bashrc"]);

  // The Codex adapter commits its writer's edits itself, so the caller's declared files have to reach it.
  const { seed, tree } = codexTree();
  for (const path of LEFT_BEHIND) write(tree, path, "");
  const home = join(seed.dir, "home");
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout });
  const outputClosed = new Promise<void>((resolve) => stdout.once("end", resolve));
  let spawned!: () => void;
  const hasSpawned = new Promise<void>((resolve) => { spawned = resolve; });
  const run = spawnCodexWorker({
    workerHome: home, cwd: tree, prompt: "add a marker", settingsFile: join(process.cwd(), "settings/worker.json"),
    runId: `${TASK}-run`, taskId: TASK, declaredFiles: [".vscode"],
    containment: { spawn: () => { spawned(); return { process: proc as never, pid: 18810, outputClosed }; }, teardown: () => { proc.emit("exit", null); } },
  }, { claudeBin: "/unused", root: home, workerProviders: { codexBin: "/bin/sh", codexModel: "gpt-6-luna" } });
  void run.catch(() => undefined);
  stdout.write('{"type":"thread.started","thread_id":"t18810"}\n{"type":"turn.started"}\n');
  stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done\nCOMMIT_MESSAGE: chore: add a marker" } })}\n`);
  stdout.end('{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}\n');
  await hasSpawned;
  proc.emit("exit", 0);
  assert.equal((await run).harnessCommit?.outcome, "committed");
  assert.equal(seed.git("show", "--name-only", "--format=", "codex-writer").trim(), ".vscode");
});

test("W1-T18810: the commits that stage a whole worktree leave them out too", () => {
  const { seed, tree } = codexTree();
  for (const path of LEFT_BEHIND) write(tree, path, "");
  assert.deepEqual(commitCodexWriterEdits(tree, "COMMIT_MESSAGE: feat(css): add a rule"), { outcome: "nothing-to-commit" });
  write(tree, "src/declared.ts", "export const a = 1;\n");
  assert.equal(commitCodexWriterEdits(tree, "COMMIT_MESSAGE: feat(css): add a rule").outcome, "committed");
  assert.equal(seed.git("show", "--name-only", "--format=", "codex-writer").trim(), "src/declared.ts");

  assert.deepEqual(runTask.commitGeneratorOutputViaGit({ cwd: tree, message: "chore(gen): run" }), { sha: "", changed: false });
  write(tree, "gen.json", "{}\n");
  assert.equal(runTask.commitGeneratorOutputViaGit({ cwd: tree, message: "chore(gen): run" }).changed, true);
  assert.equal(seed.git("show", "--name-only", "--format=", "codex-writer").trim(), "gen.json");
});
