// W1-T15200: a host git call made with `processGroup` leads its own process group, and its bound stops the whole
// group. A stalled HTTPS fetch's git-remote-https keeps git's stdout and stderr open after git alone is killed, so a
// bound that signals only git never lets the call settle.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LoopBoundedChildTimeout } from "#src/lib/loop-bounded-child.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";

/** Whether `pid` still runs; a zombie its reaper has not collected yet (/proc state Z) has stopped. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // ESRCH: gone. EPERM: alive under another uid.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
    return state !== "Z" && state !== "X";
  } catch (error) {
    // ENOENT: no procfs, or the process was just reaped; the signal probe answered. Anything else reads alive.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

async function stops(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!running(pid)) return true;
    await delay(50);
  }
  return false;
}

test("W1-T15200: a processGroup call returns git's stdout, fails as execFile does, and refuses input", async (t) => {
  const repo = gitRepo({ scope: t });
  const head = await hostWorktreeGitAsync(repo.dir, ["rev-parse", "HEAD"], { processGroup: true, timeout: 30_000 });
  assert.equal(head.trim(), repo.git("rev-parse", "HEAD"));
  assert.equal(await hostWorktreeGitAsync(repo.dir, ["rev-parse", "HEAD"], { processGroup: true }), head, "an unbounded call runs too");

  const failed = await hostWorktreeGitAsync(repo.dir, ["rev-parse", "--verify", "--quiet", "refs/heads/no-such-branch"], {
    processGroup: true, timeout: 30_000,
  }).then(() => undefined, (error: unknown) => error as { code?: unknown; message?: unknown; killed?: unknown });
  assert.ok(failed, "a nonzero git exit rejects");
  assert.ok(!(failed instanceof LoopBoundedChildTimeout), "a git that exited on its own is no timeout");
  assert.equal(failed.code, 1);
  assert.equal(failed.killed, false);
  assert.match(String(failed.message), /^Command failed: git -C .* rev-parse --verify/);

  await assert.rejects(
    hostWorktreeGitAsync(repo.dir, ["rev-parse", "HEAD"], { processGroup: true, maxBuffer: 1 }),
    { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", stdout: head[0] },
  );
  await assert.rejects(
    hostWorktreeGitAsync(repo.dir, ["hash-object", "--stdin"], { processGroup: true, input: "blob" }),
    /a processGroup call takes no input/,
  );
});

test("W1-T15200: a processGroup call stopped at its bound stops the helper git forked, which held the pipes", { timeout: 60_000 }, async (t) => {
  const repo = gitRepo({ scope: t });
  const bin = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}group-git-`));
  const pidFile = join(bin, "pids");
  const pids = (): number[] =>
    existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number).filter((pid) => pid > 0) : [];
  t.after(() => {
    for (const pid of pids()) if (running(pid)) process.kill(pid, "SIGKILL");
    rmSync(bin, { recursive: true, force: true });
  });
  // The helper keeps both pipes open after the group leader exits. The integrated cadence test covers a live leader.
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh",
    '"$RMD_GROUP_GIT_NODE" -e \'setInterval(() => {}, 1_000)\' &',
    'echo "$$ $!" > "$RMD_GROUP_GIT_PIDS"',
    "exit 0",
  ].join("\n") + "\n", { mode: 0o755 });

  const started = performance.now();
  const stopped = await hostWorktreeGitAsync(repo.dir, ["fetch", "--quiet", "origin"], {
    processGroup: true, timeout: 300, killSignal: "SIGKILL",
    env: { PATH: [bin, process.env.PATH].join(delimiter), RMD_GROUP_GIT_NODE: process.execPath, RMD_GROUP_GIT_PIDS: pidFile },
  }).then(() => undefined, (error: unknown) => error);

  assert.ok(stopped instanceof LoopBoundedChildTimeout, `the call rejects at its bound: ${String(stopped)}`);
  assert.equal(stopped.budgetMs, 300);
  assert.equal(stopped.signal, "SIGKILL");
  assert.ok(performance.now() - started < 30_000, "the call settled at its bound, not when the helper chose to exit");
  const [gitPid, helperPid] = pids();
  assert.ok(gitPid !== undefined && helperPid !== undefined, "the stand-in recorded itself and the helper it forked");
  assert.equal(await stops(gitPid), true, "git was stopped");
  assert.equal(await stops(helperPid), true, "the helper in git's group was stopped with it");
});
