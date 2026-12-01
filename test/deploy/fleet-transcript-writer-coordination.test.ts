import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixture } from "#test/helpers/host-cleanup-fixture.js";

const writer = join(REPO_ROOT, "deploy", "rmd-claude-transcript-writer.sh");

const linux = { skip: process.platform !== "linux", timeout: 15_000 };

function startFixture(t: TestContext, command: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, detached: true });
  const closed = once(child, "close");
  let finished = false;
  let cleaned = false;
  void closed.then(() => { finished = true; }, () => { finished = true; });
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (!finished && child.pid !== undefined) {
      try {
        // This group contains only the process this fixture started and its payload.
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  t.signal.addEventListener("abort", cleanup, { once: true });
  t.after(() => {
    t.signal.removeEventListener("abort", cleanup);
    cleanup();
  });
  return { child, closed };
}

async function expectOutput(t: TestContext, { child, closed }: ReturnType<typeof startFixture>, expected: string) {
  const [data] = await Promise.race([once(child.stdout, "data", { signal: t.signal }), closed]);
  assert.equal(String(data), expected);
}

function immediateStatus(command: string, args: readonly string[], env?: NodeJS.ProcessEnv) {
  const result = spawnSync(command, args, { env, timeout: 5_000, killSignal: "SIGKILL" });
  assert.ifError(result.error);
  return result.status;
}

function signalFixture(signal: NodeJS.Signals, status: number) {
  return ["-e", [
    "process.once(process.argv[1], () => process.exit(Number(process.argv[2])));",
    'process.stdout.write("ready");',
    "setInterval(() => {}, 1000);",
  ].join("\n"), signal, String(status)];
}

function writerFixture() {
  const fx = fixture();
  const { root, home } = fx;
  const lock = join(home, ".rmd-transcript-writers.lock");
  const pin = join(home, ".rmd-transcript-writers.lock-id");
  const bin = join(root, "writer-tools");
  mkdirSync(bin);
  writeFileSync(lock, "", { mode: 0o444 });
  const config = statSync(home);
  const inode = statSync(lock);
  writeFileSync(pin, `${config.dev}:${config.ino} ${inode.dev}:${inode.ino}\n`, { mode: 0o444 });
  const useCommand = (name: string, code: string): void => {
    writeFileSync(join(bin, name), "#!/bin/bash\n" + code + "\n", { mode: 0o700 });
  };
  // Model only the root-owned and immutable metadata. Locking and inode checks use the kernel.
  useCommand("stat", [
    'if [ "$1" = -c ] && [ "$2" = %u:%a ] && { [ "$4" -ef "$TEST_LOCK" ] || [ "$4" -ef "$TEST_PIN" ]; }; then',
    '  echo 0:444',
    'else PATH="$TEST_HOST_PATH" exec stat "$@"; fi',
  ].join("\n"));
  useCommand("lsattr", [
    'if [ "$3" -ef "$TEST_PIN" ] || { [ "$3" -ef "$TEST_LOCK" ] && [ "${TEST_MUTABLE_LOCK:-0}" != 1 ]; }; then',
    '  echo "----i $3"',
    'else exit 1; fi',
  ].join("\n"));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_HOST_PATH: process.env.PATH,
    TEST_LOCK: lock, TEST_PIN: pin };
  return { ...fx, lock, pin, env, useCommand };
}

test("W1-T15446 criterion 1: the shared store lock spans the writer process lifetime", linux, async (t) => {
  const { home: config, flock, lock, env } = writerFixture();
  const running = startFixture(t, writer, [config, "bash", "-c", [
    "exec 8<&-",
    "printf ready",
    "read -r _",
    'printf "%s" "$CLAUDE_CONFIG_DIR" > "$CLAUDE_CONFIG_DIR/result"',
  ].join("\n")], env);
  await expectOutput(t, running, "ready");
  assert.equal(immediateStatus(flock, ["-n", "-E", "73", lock, "true"]), 73);
  running.child.stdin.end("continue\n");
  assert.deepEqual(await running.closed, [0, null]);
  assert.equal(readFileSync(join(config, "result"), "utf8"), config);
  assert.equal(immediateStatus(flock, ["-n", lock, "true"]), 0);
});

test("W1-T15446 criterion 1: cancellation reaches the writer before its lock is released", linux, async (t) => {
  const { home, flock, lock, env } = writerFixture();
  const running = startFixture(t, writer, [home, process.execPath, ...signalFixture("SIGTERM", 37)], env);
  await expectOutput(t, running, "ready");
  assert.equal(immediateStatus(flock, ["-n", "-E", "73", lock, "true"]), 73);
  running.child.kill("SIGTERM");
  assert.deepEqual(await running.closed, [37, null]);
  assert.equal(immediateStatus(flock, ["-n", lock, "true"]), 0);
});

test("W1-T15446 criterion 1: a wrapped SIGINT preserves the writer's direct exit status", linux, async (t) => {
  const { home, env } = writerFixture();
  // Readiness means the signal callback is installed and the event loop can process it.
  const args = signalFixture("SIGINT", 46);
  for (const [command, argv] of [[process.execPath, args], [writer, [home, process.execPath, ...args]]] as const) {
    const running = startFixture(t, command, argv, env);
    await expectOutput(t, running, "ready");
    running.child.kill("SIGINT");
    assert.deepEqual(await running.closed, [46, null]);
  }
});

test("W1-T15446 criterion 1: a SIGINT death and an explicit exit 130 stay distinguishable", linux, async (t) => {
  const { home, env } = writerFixture();
  const payload = ["perl", "-e", '$|=1; $SIG{INT}="DEFAULT"; print "ready"; scalar <STDIN>; exit 130;'];
  for (const [command, argv] of [[payload[0]!, payload.slice(1)], [writer, [home, ...payload]]] as const) {
    for (const signal of [true, false]) {
      const running = startFixture(t, command, argv, env);
      await expectOutput(t, running, "ready");
      if (signal) running.child.kill("SIGINT");
      else running.child.stdin.end();
      assert.deepEqual(await running.closed, signal ? [null, "SIGINT"] : [130, null]);
    }
  }
});

test("W1-T15446 criterion 2: the exclusive owner blocks a writer opened through a store alias", linux, async (t) => {
  const { root, home, flock, lock, env, useCommand } = writerFixture();
  const alias = join(root, "container-store");
  const marker = join(home, "written");
  symlinkSync(home, alias);
  const owner = startFixture(t, flock, ["-x", lock, "bash", "-c", "printf held; read -r _"], env);
  await expectOutput(t, owner, "held");
  useCommand("flock", 'printf attempting; PATH="$TEST_HOST_PATH" exec flock "$@"');
  const writerProcess = startFixture(t, writer, [alias, "bash", "-c", ': > "$CLAUDE_CONFIG_DIR/written"'], env);
  await expectOutput(t, writerProcess, "attempting");
  assert.equal(existsSync(marker), false);
  owner.child.stdin.end("done\n");
  assert.deepEqual(await owner.closed, [0, null]);
  assert.deepEqual(await writerProcess.closed, [0, null]);
  assert.equal(existsSync(marker), true);
});

test("W1-T15446 criterion 2: the SDK resume reader shares the native writer's physical store lock", linux, async (t) => {
  const { root, home, flock, lock, env } = writerFixture();
  const alias = join(root, "managed-claude");
  symlinkSync(home, alias);
  mkdirSync(join(home, "projects"));
  writeFileSync(join(home, "projects", "resume.jsonl"), "fixture transcript\n");
  const managed = startFixture(t, writer, ["-c", 'cat "$CLAUDE_CONFIG_DIR/projects/resume.jsonl"; read -r _'], {
    ...env, CLAUDE_CONFIG_DIR: alias, RMD_CLAUDE_TRANSCRIPT_EXECUTABLE: "/bin/bash",
  });
  await expectOutput(t, managed, "fixture transcript\n");
  assert.equal(immediateStatus(flock, ["-n", "-E", "73", lock, "true"]), 73);
  assert.deepEqual(await startFixture(t, writer, [home, "true"], env).closed, [0, null]);
  managed.child.stdin.end("done\n");
  assert.deepEqual(await managed.closed, [0, null]);
  assert.equal(immediateStatus(flock, ["-n", lock, "true"]), 0);
});

test("W1-T15446 criterion 3: absent, mutable and unpinned locks are refused", linux, async (t) => {
  const { root, home, flock, lock, pin, env } = writerFixture();
  const marker = join(home, "written");
  const command = [home, "bash", "-c", ': > "$CLAUDE_CONFIG_DIR/written"'];
  assert.deepEqual(await startFixture(t, writer, command, { ...env, TEST_MUTABLE_LOCK: "1" }).closed, [75, null]);
  const savedPin = readFileSync(pin, "utf8");
  unlinkSync(pin);
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [75, null]);
  writeFileSync(pin, savedPin, { mode: 0o444 });
  renameSync(lock, `${lock}.old`);
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [75, null]);
  const other = join(root, "other-lock");
  writeFileSync(other, "");
  symlinkSync(other, lock);
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [75, null]);
  assert.equal(existsSync(marker), false);
  unlinkSync(lock);
  // The new inode looks immutable and root-owned to the fixture probes, but the provisioned pin still names the old inode.
  writeFileSync(lock, "", { mode: 0o444 });
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [75, null]);
  assert.equal(existsSync(marker), false);
  assert.equal(immediateStatus(flock, ["-n", "-x", lock, "bash", "-c", ': > "$1"', "fixture", marker]), 0);
  assert.equal(existsSync(marker), true, "a raw opener is not evidence of enrollment");
});

test("W1-T15446 criterion 3: a lock replaced during acquisition cannot reach the payload", linux, async (t) => {
  const { home, env, useCommand } = writerFixture();
  useCommand("flock", 'PATH="$TEST_HOST_PATH" flock "$@" || exit\nmv "$TEST_LOCK" "$TEST_LOCK.old"\n: > "$TEST_LOCK"');
  const running = startFixture(t, writer, [home, "bash", "-c", ': > "$CLAUDE_CONFIG_DIR/written"'], env);
  assert.deepEqual(await running.closed, [75, null]);
  assert.equal(existsSync(join(home, "written")), false);
});
