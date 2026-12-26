/**
 * The plan merge check gives git files for its input and output, because one batch read is tens of MB and a pipe would
 * wait on the daemon's loop. The spawn helper could not carry files, so the daemon forked for each of those calls.
 *
 * OBSERVED 2026-12-26 on core: this file's calls took 134 s of the daemon's main thread in four 30 minute CPU rows. A
 * start through the helper held the loop for 0.1 ms, and a start from the daemon for 78 ms.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { planSafetyGitAsync, type PlanSafetyGitResult } from "#src/lib/plan-pr-merge-safety.js";
import { installSpawnHelper, runDirect, startSpawnHelper, type SpawnRequest, type SpawnResult } from "#src/lib/spawn-helper.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("the plan merge check starts git through the installed helper, with its input and output in files", async (t) => {
  const repo = gitRepo({ kind: "plan-safety-routed" });
  t.after(() => repo.cleanup());
  const rows: Array<Record<string, unknown>> = [];
  const helper = startSpawnHelper({ log: (step, extra) => void rows.push({ step, ...extra }) });
  installSpawnHelper(helper);
  t.after(() => { installSpawnHelper(undefined); helper.stop(); });
  const git = planSafetyGitAsync(repo.dir);

  writeFileSync(join(repo.dir, "blob.txt"), "é".repeat(200_000));
  const id = repo.git("hash-object", "-w", "blob.txt");
  const batch = (await git(["cat-file", "--batch"], `${id}\n${id}\n`)) as PlanSafetyGitResult;
  assert.deepEqual({ status: batch.status, signal: batch.signal, stderr: batch.stderr }, { status: 0, signal: null, stderr: "" });
  assert.equal(batch.stdout, `${id} blob 400000\n${"é".repeat(200_000)}\n`.repeat(2));

  const missing = (await git(["cat-file", "-p", "0".repeat(40)])) as PlanSafetyGitResult;
  assert.equal(missing.status, 128);
  assert.match(String(missing.stderr), /^fatal: /);
  assert.deepEqual(rows.map((r) => [r.step, r.via, r.command]), [["spawn.routed", "helper", "git"], ["spawn.routed", "helper", "git"]]);
});

test("a git call that could not start is a failure that names why", async (t) => {
  const { dir } = ownedFixtureDir(t, "plan-safety-no-dir");
  const read = (await planSafetyGitAsync(join(dir, "gone"))(["rev-parse", "HEAD"])) as PlanSafetyGitResult;
  assert.deepEqual({ status: read.status, stdout: read.stdout, signal: read.signal }, { status: null, stdout: "", signal: null });
  assert.match(String(read.stderr), /spawn git ENOENT/);
});

test("a git call stopped at its bound, or that wrote more than the cap, is never read as an answer", async (t) => {
  const { dir } = ownedFixtureDir(t, "plan-safety-bounds");
  let write = (_out: string): void => {};
  let answer: Partial<SpawnResult> = {};
  const asked: SpawnRequest[] = [];
  installSpawnHelper({ pid: undefined, unhealthy: () => undefined, noteDirect: () => assert.fail("the helper was passed over"), stop: () => undefined,
    run: async (request) => {
      asked.push(request);
      write(request.files!.out);
      return { exitCode: 0, signal: null, stdout: "", stderr: "git's words", via: "helper", sync_ms: 0, ...answer };
    } });
  t.after(() => installSpawnHelper(undefined));
  const git = planSafetyGitAsync(dir);

  write = (out) => writeFileSync(out, "half an ans");
  answer = { timedOut: true };
  assert.deepEqual(await git(["fetch"]), { status: null, stdout: "half an ans", signal: "SIGTERM", stderr: "git's words" }, "a child that trapped the signal");
  answer = { timedOut: true, exitCode: null, signal: "SIGKILL" };
  assert.equal((await git(["fetch"])).signal, "SIGKILL");

  answer = {};
  write = (out) => { writeFileSync(out, ""); truncateSync(out, (1 << 26) + 1); };
  assert.deepEqual(await git(["cat-file"]), { status: null, stdout: "", signal: null, stderr: "git's words\nERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
  assert.deepEqual(asked.map((r) => [r.file, r.cwd, r.timeoutMs, existsSync(r.files!.out)]), asked.map(() => ["git", dir, 60_000, false]),
    "each call's files are removed once they are read");
});

test("a child on files answers the same through the helper and without it", async (t) => {
  const { dir } = ownedFixtureDir(t, "spawn-on-files");
  const helper = startSpawnHelper();
  t.after(() => helper.stop());
  const input = join(dir, "in");
  writeFileSync(input, "asked");
  const shell = (script: string, extra: Partial<SpawnRequest>): SpawnRequest => ({ file: "sh", args: ["-c", script], ...extra });
  const facts = ({ exitCode, signal, stdout, stderr, error, timedOut }: SpawnResult) => ({ exitCode, signal, stdout, stderr, error, timedOut });
  for (const [name, run] of [["helper", helper.run.bind(helper)], ["direct", (r: SpawnRequest) => runDirect(r)]] as const) {
    const out = join(dir, `${name}.out`);
    writeFileSync(out, "what an earlier call left, longer than the answer");
    assert.deepEqual(facts(await run(shell("cat; printf said >&2; exit 3", { files: { in: input, out } }))),
      { exitCode: 3, signal: null, stdout: "", stderr: "said", error: undefined, timedOut: undefined }, name);
    assert.equal(readFileSync(out, "utf8"), "asked", name);
    assert.equal((await run(shell("cat", { files: { out } }))).exitCode, 0, `${name}: no input file reads as empty input`);
    assert.equal(readFileSync(out, "utf8"), "", name);
    assert.deepEqual(facts(await run(shell("exec sleep 30", { files: { out }, timeoutMs: 100 }))),
      { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", error: undefined, timedOut: true }, name);
    assert.equal((await run({ file: "no-such-program-here", files: { out } })).error, "ENOENT", name);
    assert.equal((await run(shell("true", { files: { in: join(dir, "absent"), out } }))).error, "ENOENT", `${name}: an input file that is not there`);
  }
  assert.equal(existsSync(join(dir, "absent")), false);
  assert.equal(helper.unhealthy(), undefined, "a request that can't be served costs that request, not the helper");
});
